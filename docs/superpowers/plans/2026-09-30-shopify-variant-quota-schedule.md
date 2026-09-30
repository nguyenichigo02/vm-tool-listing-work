# Shopify Variant Quota + Tăng tốc publish Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** (1) Trước khi publish wizard, ước tính quota tạo variant/ngày của Shopify cho store; nếu không đủ thì cho "Hẹn publish" cả draft, hệ thống tự chạy khi quota reset. (2) Rút ngắn thời gian từ lúc Printify đẩy xong đến lúc listing hoàn tất trên Shopify (Task 8–10).

**Architecture:** Một module thuần (không I/O) tính cửa sổ quota 24h trượt và tìm slot publish sớm nhất. Một module nguồn dữ liệu đọc Shopify (tổng variant, variant tạo gần đây) + DB (job đang chạy / đã hẹn). Route publish dùng kết quả để publish ngay hoặc tạo attempt với `publish_outbox.next_attempt_at` = giờ hẹn — dispatcher outbox hiện có đã chỉ lấy row đến hạn, nên không cần hàng đợi mới. Trạng thái "đã hẹn" lưu trên `publish_jobs` (`status=PENDING`, `reason_code=SHOPIFY_VARIANT_QUOTA_SCHEDULED`, `next_retry_at=giờ hẹn`) — **không cần migration**. Phần tăng tốc: **webhook `products/create` là đường chính**. Khi Shopify có product mới, app promote ngay delayed job check đang chờ. **Polling là lưới an toàn**: lịch check dày hơn ở 12 phút đầu, phòng khi webhook trễ, mất, hoặc tới lúc product chưa đủ variant. Ngoài ra bỏ lock Printify ở bước check (chỉ đọc).

**Tech Stack:** Next.js route handlers, Prisma (PostgreSQL), BullMQ outbox dispatcher, Shopify Admin GraphQL, tests `node:test` chạy bằng `pnpm exec tsx --test <file>` từ thư mục gốc app (source-test đọc file theo đường dẫn tương đối từ gốc repo, giống `step-5-source.test.ts`).

## Global Constraints

- Áp dụng cho **mọi store**; giới hạn chỉ có hiệu lực khi store có **≥ 50.000 variant** (`productVariantsCount(limit: null)`).
- Ngân sách: **900 variant / cửa sổ 24h** (biên an toàn dưới mức 1.000 của Shopify).
- Cửa sổ 24h **bắt đầu từ lần tạo variant đầu tiên** sau khi cửa sổ trước hết hạn (không theo nửa đêm/giờ US). Giờ hẹn = hết cửa sổ + **10 phút** đệm.
- **Hẹn cả draft** — không tách một phần. Draft cần > 900 variant → từ chối, yêu cầu giảm màu/size hoặc tách draft.
- Check Shopify lỗi (token, mạng) → **fail-open**: cho publish như cũ, log `console.warn`, UI hiện "Không kiểm tra được quota".
- Không thêm migration Prisma. Không đổi logic worker ngoài việc xoá cờ hẹn khi attempt bắt đầu chạy.
- Hiển thị giờ theo `Asia/Ho_Chi_Minh`, định dạng `HH:mm dd/MM`.
- Import tĩnh ở đầu file, nhóm: Node builtins → packages → `@/` → relative (AGENTS.md). Dùng pnpm.

## Điều kiện trước khi bắt đầu

Working tree trên `main` đang có thay đổi chưa commit (request-gate, shopify-sync, worker, step-5, WizardListClient…). **Mày commit chúng trước** (hoặc stash), rồi tạo branch `feat/shopify-variant-quota` từ `main`. Task 6, 7 sửa đúng 2 file UI đang dở; Task 8, 9 sửa `worker.ts`. Riêng bản sửa rate-limit (`request-gate.ts`, `shopify-sync.ts`, `worker.ts` dòng `rethrowIfPublishRetryControl`) **cần được commit và deploy** — đây là mục tối ưu thứ 3 đã thống nhất; plan này không viết lại nó.

## File Structure

| File | Trách nhiệm |
|---|---|
| Create `src/lib/publish/shopify-variant-quota.ts` | Hằng số, tính cửa sổ quota, tìm slot, đếm variant cần publish, format giờ. Thuần, dùng được cả client lẫn server. |
| Create `src/lib/publish/shopify-variant-quota.test.ts` | Unit test module trên. |
| Create `src/lib/publish/shopify-variant-quota-source.ts` | Đọc Shopify (tổng variant, variant tạo trong 48h, có cache) + DB (in-flight, đã hẹn); ghép thành `VariantQuotaView`. |
| Create `src/lib/publish/shopify-variant-quota-source.test.ts` | Test với fake GraphQL client và fake db. |
| Modify `src/app/api/wizard/drafts/[id]/publish/route.ts` | Check quota trong transaction, 409/422 khi không đủ, tạo attempt hẹn giờ khi `acceptSchedule`. |
| Modify `src/app/api/wizard/drafts/[id]/publish/variant-limit-response.ts` | Body lỗi quota. |
| Create `src/app/api/wizard/drafts/[id]/publish/variant-quota-source.test.ts` | Source-contract test cho route. |
| Modify `src/lib/jobs/workers/publish-worker.ts` | Xoá cờ hẹn khi attempt chuyển RUNNING. |
| Modify `src/app/api/wizard/drafts/[id]/route.ts` + `src/app/(authed)/wizard/[draftId]/layout.tsx` + `src/lib/wizard/use-wizard-store.ts` | GET trả `variantQuota` khi `?expand=quota`. |
| Modify `src/app/(authed)/wizard/[draftId]/step-5/page.tsx` + Create `step-5/variant-quota-notice.tsx` | Banner quota, nút "Hẹn publish lúc …", trạng thái đã hẹn, poll chậm khi chỉ còn job hẹn. |
| Modify `src/app/(authed)/wizard/WizardListClient.tsx` | Badge "Hẹn publish HH:mm". |
| Modify `src/lib/publish/worker.ts` | Lịch check Shopify mới (Task 8); bỏ lock ở nhánh resume (Task 9). |
| Create `src/lib/publish/shopify-product-webhook.ts` + `src/app/api/webhooks/shopify/products/route.ts` | Webhook `products/create` → promote delayed reconcile job. |
| Modify `src/lib/webhooks/registration.ts` + Create `scripts/register-shopify-product-webhooks.ts` | Đăng ký webhook qua API cho mọi store. |

---

### Task 1: Module tính quota thuần

**Files:**
- Create: `src/lib/publish/shopify-variant-quota.ts`
- Test: `src/lib/publish/shopify-variant-quota.test.ts`

**Interfaces:**
- Produces:
  - `SHOPIFY_VARIANT_QUOTA_STORE_THRESHOLD = 50_000`, `SHOPIFY_DAILY_VARIANT_BUDGET = 900`, `SHOPIFY_VARIANT_QUOTA_WINDOW_MS`, `SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS`, `VARIANT_QUOTA_SCHEDULED_REASON = "SHOPIFY_VARIANT_QUOTA_SCHEDULED"`
  - `type VariantEvent = { at: Date; variants: number }`
  - `buildQuotaWindows(events: VariantEvent[]): QuotaWindow[]`
  - `planVariantPublishSlot(input: VariantQuotaPlanInput): VariantQuotaPlan`
  - `countVariantsToPublish(units: PublishUnitCount[], listings: ListingForQuota[]): number`
  - `type VariantQuotaView` (JSON-safe, dùng ở API + UI)
  - `formatQuotaTime(iso: string): string`

- [ ] **Step 1: Viết test fail**

```ts
// src/lib/publish/shopify-variant-quota.test.ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildQuotaWindows,
  countVariantsToPublish,
  formatQuotaTime,
  planVariantPublishSlot,
  SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS,
} from "./shopify-variant-quota";

const H = 60 * 60_000;
const t0 = new Date("2026-09-29T12:41:00Z");
const at = (hoursAfterT0: number) => new Date(t0.getTime() + hoursAfterT0 * H);

describe("buildQuotaWindows", () => {
  it("starts a new 24h window at the first event after the previous window expired", () => {
    const windows = buildQuotaWindows([
      { at: at(0), variants: 600 },
      { at: at(4), variants: 200 },
      { at: at(25), variants: 100 },
    ]);
    assert.equal(windows.length, 2);
    assert.equal(windows[0].variants, 800);
    assert.equal(windows[0].end, at(24).getTime());
    assert.equal(windows[1].start, at(25).getTime());
  });

  it("ignores zero-variant events", () => {
    assert.equal(buildQuotaWindows([{ at: at(0), variants: 0 }]).length, 0);
  });
});

describe("planVariantPublishSlot", () => {
  it("publishes now when the current window has room", () => {
    const plan = planVariantPublishSlot({
      now: at(2),
      needed: 300,
      creations: [{ at: at(0), variants: 500 }],
      inFlightVariants: 0,
      scheduled: [],
    });
    assert.equal(plan.decision, "NOW");
    assert.equal(plan.used, 500);
    assert.equal(plan.remaining, 400);
    assert.equal(plan.resetAt?.getTime(), at(24).getTime());
  });

  it("counts in-flight variants against the current window", () => {
    const plan = planVariantPublishSlot({
      now: at(2),
      needed: 300,
      creations: [{ at: at(0), variants: 500 }],
      inFlightVariants: 200,
      scheduled: [],
    });
    assert.equal(plan.decision, "SCHEDULE");
  });

  it("schedules the whole draft right after the window resets (+buffer)", () => {
    const plan = planVariantPublishSlot({
      now: at(5),
      needed: 552,
      creations: [{ at: at(0), variants: 2619 }],
      inFlightVariants: 0,
      scheduled: [],
    });
    assert.equal(plan.decision, "SCHEDULE");
    assert.equal(plan.remaining, 0);
    assert.equal(
      plan.scheduledFor?.getTime(),
      at(24).getTime() + SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS,
    );
  });

  it("pushes a draft to the following window when earlier reservations fill the next one", () => {
    const firstSlot = new Date(at(24).getTime() + SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS);
    const plan = planVariantPublishSlot({
      now: at(5),
      needed: 552,
      creations: [{ at: at(0), variants: 2619 }],
      inFlightVariants: 0,
      scheduled: [{ at: firstSlot, variants: 552 }],
    });
    assert.equal(plan.decision, "SCHEDULE");
    assert.equal(
      plan.scheduledFor?.getTime(),
      firstSlot.getTime() + 24 * H + SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS,
    );
  });

  it("rejects drafts larger than the daily budget", () => {
    const plan = planVariantPublishSlot({
      now: at(5),
      needed: 901,
      creations: [],
      inFlightVariants: 0,
      scheduled: [],
    });
    assert.equal(plan.decision, "TOO_LARGE");
    assert.equal(plan.scheduledFor, null);
  });

  it("publishes now when there is no active window", () => {
    const plan = planVariantPublishSlot({
      now: at(30),
      needed: 552,
      creations: [{ at: at(0), variants: 2619 }],
      inFlightVariants: 0,
      scheduled: [],
    });
    assert.equal(plan.decision, "NOW");
    assert.equal(plan.used, 0);
    assert.equal(plan.resetAt, null);
  });
});

describe("countVariantsToPublish", () => {
  const units = [
    { unitType: "PAIR" as const, unitId: "pair-1", selectedCount: 56 },
    { unitType: "PAIR" as const, unitId: "pair-2", selectedCount: 56 },
    { unitType: "DESIGN" as const, unitId: "dd-1", selectedCount: 48 },
  ];

  it("counts units without listings and failed listings, skips active/publishing ones", () => {
    const total = countVariantsToPublish(units, [
      { status: "ACTIVE", wizardDraftDesignId: "x", wizardDraftDesignPairId: "pair-1" },
      { status: "FAILED", wizardDraftDesignId: "y", wizardDraftDesignPairId: "pair-2" },
    ]);
    assert.equal(total, 56 + 48);
  });

  it("skips listings still publishing", () => {
    const total = countVariantsToPublish(units.slice(2), [
      { status: "PUBLISHING", wizardDraftDesignId: "dd-1", wizardDraftDesignPairId: null },
    ]);
    assert.equal(total, 0);
  });
});

describe("formatQuotaTime", () => {
  it("formats in Asia/Ho_Chi_Minh", () => {
    assert.equal(formatQuotaTime("2026-09-30T12:51:00.000Z"), "19:51 30/09");
  });
});
```

- [ ] **Step 2: Chạy test, xác nhận fail**

Run: `pnpm exec tsx --test src/lib/publish/shopify-variant-quota.test.ts`
Expected: FAIL — `Cannot find module './shopify-variant-quota'`.

- [ ] **Step 3: Viết implementation**

```ts
// src/lib/publish/shopify-variant-quota.ts
export const SHOPIFY_VARIANT_QUOTA_STORE_THRESHOLD = 50_000;
export const SHOPIFY_DAILY_VARIANT_BUDGET = 900;
export const SHOPIFY_VARIANT_QUOTA_WINDOW_MS = 24 * 60 * 60_000;
export const SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS = 10 * 60_000;
export const VARIANT_QUOTA_SCHEDULED_REASON = "SHOPIFY_VARIANT_QUOTA_SCHEDULED";

const MAX_SLOT_SEARCH = 60;
const RETRYABLE_LISTING_STATUSES = new Set(["FAILED", "PARTIAL_FAILURE"]);

export type VariantEvent = { at: Date; variants: number };
export type QuotaWindow = { start: number; end: number; variants: number };

export type VariantQuotaPlanInput = {
  now: Date;
  needed: number;
  creations: VariantEvent[];
  inFlightVariants: number;
  scheduled: VariantEvent[];
  budget?: number;
};

export type VariantQuotaDecision = "NOW" | "SCHEDULE" | "TOO_LARGE";

export type VariantQuotaPlan = {
  decision: VariantQuotaDecision;
  used: number;
  remaining: number;
  resetAt: Date | null;
  scheduledFor: Date | null;
};

export type VariantQuotaView = {
  applies: boolean;
  checkFailed: boolean;
  totalVariants: number | null;
  budget: number;
  needed: number;
  used: number;
  remaining: number;
  resetAt: string | null;
  decision: VariantQuotaDecision;
  scheduledFor: string | null;
};

export type PublishUnitCount = {
  unitType: "PAIR" | "DESIGN";
  unitId: string;
  selectedCount: number;
};

export type ListingForQuota = {
  status: string;
  wizardDraftDesignId: string | null;
  wizardDraftDesignPairId: string | null;
};

export function buildQuotaWindows(
  events: VariantEvent[],
  windowMs = SHOPIFY_VARIANT_QUOTA_WINDOW_MS,
): QuotaWindow[] {
  const sorted = events
    .filter((event) => event.variants > 0)
    .map((event) => ({ at: event.at.getTime(), variants: event.variants }))
    .sort((a, b) => a.at - b.at);
  const windows: QuotaWindow[] = [];
  for (const event of sorted) {
    const last = windows.at(-1);
    if (!last || event.at >= last.end) {
      windows.push({ start: event.at, end: event.at + windowMs, variants: event.variants });
    } else {
      last.variants += event.variants;
    }
  }
  return windows;
}

function windowAt(windows: QuotaWindow[], time: number): QuotaWindow | null {
  return windows.find((window) => time >= window.start && time < window.end) ?? null;
}

export function planVariantPublishSlot(input: VariantQuotaPlanInput): VariantQuotaPlan {
  const budget = input.budget ?? SHOPIFY_DAILY_VARIANT_BUDGET;
  const nowMs = input.now.getTime();
  const baseEvents: VariantEvent[] = [
    ...input.creations,
    ...input.scheduled,
    ...(input.inFlightVariants > 0 ? [{ at: input.now, variants: input.inFlightVariants }] : []),
  ];
  const baseWindows = buildQuotaWindows(baseEvents);
  const current = windowAt(baseWindows, nowMs);
  const used = current?.variants ?? 0;
  const summary = {
    used,
    remaining: Math.max(0, budget - used),
    resetAt: current ? new Date(current.end) : null,
  };

  if (input.needed > budget) {
    return { decision: "TOO_LARGE", ...summary, scheduledFor: null };
  }

  const fits = (time: number) => {
    const windows = buildQuotaWindows([
      ...baseEvents,
      { at: new Date(time), variants: input.needed },
    ]);
    return (windowAt(windows, time)?.variants ?? 0) <= budget;
  };

  let candidate = nowMs;
  for (let i = 0; i < MAX_SLOT_SEARCH; i += 1) {
    if (fits(candidate)) {
      return candidate === nowMs
        ? { decision: "NOW", ...summary, scheduledFor: null }
        : { decision: "SCHEDULE", ...summary, scheduledFor: new Date(candidate) };
    }
    const blocking =
      windowAt(baseWindows, candidate) ?? baseWindows.find((window) => window.start > candidate);
    if (!blocking) break;
    candidate = blocking.end + SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS;
  }
  throw new Error("Unable to find a Shopify variant quota slot");
}

export function countVariantsToPublish(
  units: PublishUnitCount[],
  listings: ListingForQuota[],
): number {
  return units.reduce((sum, unit) => {
    const listing = listings.find((candidate) =>
      unit.unitType === "PAIR"
        ? candidate.wizardDraftDesignPairId === unit.unitId
        : candidate.wizardDraftDesignId === unit.unitId && !candidate.wizardDraftDesignPairId,
    );
    if (!listing || RETRYABLE_LISTING_STATUSES.has(listing.status)) {
      return sum + unit.selectedCount;
    }
    return sum;
  }, 0);
}

export function formatQuotaTime(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    hour12: false,
  }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("hour")}:${part("minute")} ${part("day")}/${part("month")}`;
}
```

`countVariantsToPublish` khớp logic route: listing `FAILED`/`PARTIAL_FAILURE` luôn được publish lại (`shouldRetryExistingListing` trả true vì trạng thái terminal), listing khác thì bỏ qua.

- [ ] **Step 4: Chạy test, xác nhận pass**

Run: `pnpm exec tsx --test src/lib/publish/shopify-variant-quota.test.ts`
Expected: PASS toàn bộ.

- [ ] **Step 5: Commit**

```bash
git add src/lib/publish/shopify-variant-quota.ts src/lib/publish/shopify-variant-quota.test.ts
git commit -m "feat(publish): add Shopify variant quota planner"
```

---

### Task 2: Nguồn dữ liệu quota (Shopify + DB)

**Files:**
- Create: `src/lib/publish/shopify-variant-quota-source.ts`
- Test: `src/lib/publish/shopify-variant-quota-source.test.ts`

**Interfaces:**
- Consumes (Task 1): `planVariantPublishSlot`, `VariantEvent`, `VariantQuotaView`, các hằng số.
- Produces:
  - `fetchShopifyVariantTotal(client: GraphqlClient): Promise<number>`
  - `fetchShopifyVariantCreations(client: GraphqlClient, since: Date): Promise<VariantEvent[]>`
  - `loadStoreVariantReservations(db: QuotaDb, storeId: string): Promise<{ inFlightVariants: number; scheduled: VariantEvent[] }>`
  - `type StoreVariantQuotaSnapshot = { applies: boolean; checkFailed: boolean; totalVariants: number | null; creations: VariantEvent[] }`
  - `loadStoreVariantQuotaSnapshot(storeId: string, now: Date): Promise<StoreVariantQuotaSnapshot>`
  - `evaluateStoreVariantQuota(input: { db: QuotaDb; storeId: string; needed: number; now: Date; snapshot: StoreVariantQuotaSnapshot }): Promise<VariantQuotaView>`

- [ ] **Step 1: Viết test fail**

```ts
// src/lib/publish/shopify-variant-quota-source.test.ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateStoreVariantQuota,
  fetchShopifyVariantCreations,
  fetchShopifyVariantTotal,
  loadStoreVariantReservations,
} from "./shopify-variant-quota-source";
import { VARIANT_QUOTA_SCHEDULED_REASON } from "./shopify-variant-quota";

describe("fetchShopifyVariantTotal", () => {
  it("requests an uncapped exact count", async () => {
    const queries: string[] = [];
    const total = await fetchShopifyVariantTotal({
      graphql: async (query: string) => {
        queries.push(query);
        return { productVariantsCount: { count: 54779, precision: "EXACT" } } as never;
      },
    });
    assert.equal(total, 54779);
    assert.match(queries[0], /productVariantsCount\(limit: null\)/);
  });
});

describe("fetchShopifyVariantCreations", () => {
  it("paginates products created since the lookback and maps variant counts", async () => {
    const pages = [
      {
        products: {
          pageInfo: { hasNextPage: true, endCursor: "c1" },
          nodes: [{ createdAt: "2026-09-29T12:41:01Z", variantsCount: { count: 60 } }],
        },
      },
      {
        products: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ createdAt: "2026-09-29T13:56:57Z", variantsCount: { count: 32 } }],
        },
      },
    ];
    const variables: unknown[] = [];
    const events = await fetchShopifyVariantCreations(
      {
        graphql: async (_query: string, vars?: Record<string, unknown>) => {
          variables.push(vars);
          return pages.shift() as never;
        },
      },
      new Date("2026-09-28T16:00:00Z"),
    );
    assert.deepEqual(
      events.map((event) => [event.at.toISOString(), event.variants]),
      [
        ["2026-09-29T12:41:01.000Z", 60],
        ["2026-09-29T13:56:57.000Z", 32],
      ],
    );
    assert.deepEqual(variables[1], {
      after: "c1",
      query: "created_at:>='2026-09-28T16:00:00.000Z'",
    });
  });
});

describe("loadStoreVariantReservations", () => {
  it("splits scheduled reservations from in-flight attempts", async () => {
    const scheduledAt = new Date("2026-09-30T12:51:00Z");
    const result = await loadStoreVariantReservations(
      {
        publishJob: {
          findMany: async () => [
            {
              reasonCode: VARIANT_QUOTA_SCHEDULED_REASON,
              nextRetryAt: scheduledAt,
              progressData: { selectedVariantCount: 56 },
            },
            { reasonCode: null, nextRetryAt: null, progressData: { selectedVariantCount: 42 } },
            { reasonCode: null, nextRetryAt: null, progressData: null },
          ],
        },
      } as never,
      "store-1",
    );
    assert.equal(result.inFlightVariants, 42);
    assert.deepEqual(result.scheduled, [{ at: scheduledAt, variants: 56 }]);
  });
});

describe("evaluateStoreVariantQuota", () => {
  it("returns an unrestricted NOW view when the store is under the threshold", async () => {
    const view = await evaluateStoreVariantQuota({
      db: { publishJob: { findMany: async () => [] } } as never,
      storeId: "store-1",
      needed: 552,
      now: new Date("2026-09-29T17:00:00Z"),
      snapshot: { applies: false, checkFailed: false, totalVariants: 12000, creations: [] },
    });
    assert.equal(view.applies, false);
    assert.equal(view.decision, "NOW");
  });

  it("schedules when the store is over the threshold and the window is exhausted", async () => {
    const view = await evaluateStoreVariantQuota({
      db: { publishJob: { findMany: async () => [] } } as never,
      storeId: "store-1",
      needed: 552,
      now: new Date("2026-09-29T17:00:00Z"),
      snapshot: {
        applies: true,
        checkFailed: false,
        totalVariants: 54779,
        creations: [{ at: new Date("2026-09-29T12:41:01Z"), variants: 2619 }],
      },
    });
    assert.equal(view.decision, "SCHEDULE");
    assert.equal(view.scheduledFor, "2026-09-30T12:51:01.000Z");
  });
});
```

- [ ] **Step 2: Chạy test, xác nhận fail**

Run: `pnpm exec tsx --test src/lib/publish/shopify-variant-quota-source.test.ts`
Expected: FAIL — module chưa tồn tại.

- [ ] **Step 3: Viết implementation**

```ts
// src/lib/publish/shopify-variant-quota-source.ts
import type { Prisma } from "@prisma/client";
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { ShopifyClient } from "@/lib/shopify/client";
import {
  planVariantPublishSlot,
  SHOPIFY_DAILY_VARIANT_BUDGET,
  SHOPIFY_VARIANT_QUOTA_STORE_THRESHOLD,
  SHOPIFY_VARIANT_QUOTA_WINDOW_MS,
  VARIANT_QUOTA_SCHEDULED_REASON,
  type VariantEvent,
  type VariantQuotaView,
} from "./shopify-variant-quota";

type GraphqlClient = Pick<ShopifyClient, "graphql">;
type QuotaDb = Pick<Prisma.TransactionClient, "publishJob">;

export type StoreVariantQuotaSnapshot = {
  applies: boolean;
  checkFailed: boolean;
  totalVariants: number | null;
  creations: VariantEvent[];
};

const TOTAL_CACHE_TTL_MS = 10 * 60_000;
const CREATIONS_CACHE_TTL_MS = 60_000;
const CREATION_LOOKBACK_MS = 2 * SHOPIFY_VARIANT_QUOTA_WINDOW_MS;
const totalCache = new Map<string, { value: number; expiresAt: number }>();
const creationsCache = new Map<string, { value: VariantEvent[]; expiresAt: number }>();

const PRODUCTS_CREATED_SINCE_QUERY = `
  query VariantQuotaProducts($after: String, $query: String!) {
    products(first: 250, after: $after, query: $query, sortKey: CREATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes { createdAt variantsCount { count } }
    }
  }
`;

export async function fetchShopifyVariantTotal(client: GraphqlClient): Promise<number> {
  const data = await client.graphql<{ productVariantsCount: { count: number } }>(
    `query VariantQuotaTotal { productVariantsCount(limit: null) { count precision } }`,
  );
  return data.productVariantsCount.count;
}

export async function fetchShopifyVariantCreations(
  client: GraphqlClient,
  since: Date,
): Promise<VariantEvent[]> {
  const events: VariantEvent[] = [];
  let after: string | null = null;
  do {
    const data: {
      products: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{ createdAt: string; variantsCount: { count: number } }>;
      };
    } = await client.graphql(PRODUCTS_CREATED_SINCE_QUERY, {
      after,
      query: `created_at:>='${since.toISOString()}'`,
    });
    for (const node of data.products.nodes) {
      events.push({ at: new Date(node.createdAt), variants: node.variantsCount.count });
    }
    after = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
  } while (after);
  return events;
}

function readSelectedVariantCount(progressData: Prisma.JsonValue | null): number {
  if (!progressData || typeof progressData !== "object" || Array.isArray(progressData)) return 0;
  const count = Number((progressData as Prisma.JsonObject).selectedVariantCount);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

export async function loadStoreVariantReservations(
  db: QuotaDb,
  storeId: string,
): Promise<{ inFlightVariants: number; scheduled: VariantEvent[] }> {
  const jobs = await db.publishJob.findMany({
    where: {
      stage: "PRINTIFY",
      listing: { storeId, shopifyProductId: null },
      attempt: { status: { in: ["PENDING", "RUNNING"] } },
    },
    select: { reasonCode: true, nextRetryAt: true, progressData: true },
  });
  let inFlightVariants = 0;
  const scheduled: VariantEvent[] = [];
  for (const job of jobs) {
    const variants = readSelectedVariantCount(job.progressData);
    if (variants === 0) continue;
    if (job.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON && job.nextRetryAt) {
      scheduled.push({ at: job.nextRetryAt, variants });
    } else {
      inFlightVariants += variants;
    }
  }
  return { inFlightVariants, scheduled };
}

async function readCached<T>(
  cache: Map<string, { value: T; expiresAt: number }>,
  key: string,
  ttlMs: number,
  load: () => Promise<T>,
): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const value = await load();
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

export async function loadStoreVariantQuotaSnapshot(
  storeId: string,
  now: Date,
): Promise<StoreVariantQuotaSnapshot> {
  try {
    const [store, credentials] = await Promise.all([
      prisma.store.findUnique({ where: { id: storeId }, select: { shopifyDomain: true } }),
      prisma.storeCredentials.findUnique({
        where: { storeId },
        select: { shopifyTokenEncrypted: true },
      }),
    ]);
    if (!store?.shopifyDomain || !credentials?.shopifyTokenEncrypted) {
      throw new Error("Shopify credentials missing");
    }
    const client = new ShopifyClient(store.shopifyDomain, decrypt(credentials.shopifyTokenEncrypted));
    const totalVariants = await readCached(totalCache, storeId, TOTAL_CACHE_TTL_MS, () =>
      fetchShopifyVariantTotal(client),
    );
    if (totalVariants < SHOPIFY_VARIANT_QUOTA_STORE_THRESHOLD) {
      return { applies: false, checkFailed: false, totalVariants, creations: [] };
    }
    const creations = await readCached(creationsCache, storeId, CREATIONS_CACHE_TTL_MS, () =>
      fetchShopifyVariantCreations(client, new Date(now.getTime() - CREATION_LOOKBACK_MS)),
    );
    return { applies: true, checkFailed: false, totalVariants, creations };
  } catch (error) {
    console.warn("[VariantQuota] Shopify quota check failed; allowing publish", {
      storeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { applies: false, checkFailed: true, totalVariants: null, creations: [] };
  }
}

export async function evaluateStoreVariantQuota(input: {
  db: QuotaDb;
  storeId: string;
  needed: number;
  now: Date;
  snapshot: StoreVariantQuotaSnapshot;
}): Promise<VariantQuotaView> {
  const base = {
    applies: input.snapshot.applies,
    checkFailed: input.snapshot.checkFailed,
    totalVariants: input.snapshot.totalVariants,
    budget: SHOPIFY_DAILY_VARIANT_BUDGET,
    needed: input.needed,
  };
  if (!input.snapshot.applies || input.needed === 0) {
    return {
      ...base,
      used: 0,
      remaining: SHOPIFY_DAILY_VARIANT_BUDGET,
      resetAt: null,
      decision: "NOW",
      scheduledFor: null,
    };
  }
  const reservations = await loadStoreVariantReservations(input.db, input.storeId);
  const plan = planVariantPublishSlot({
    now: input.now,
    needed: input.needed,
    creations: input.snapshot.creations,
    inFlightVariants: reservations.inFlightVariants,
    scheduled: reservations.scheduled,
  });
  return {
    ...base,
    used: plan.used,
    remaining: plan.remaining,
    resetAt: plan.resetAt?.toISOString() ?? null,
    decision: plan.decision,
    scheduledFor: plan.scheduledFor?.toISOString() ?? null,
  };
}
```

Ghi chú cho người implement: `variantsCount` là số hiện tại của product, không phải số lúc tạo. Mức sai lệch này chấp nhận được (plan chỉ ước tính, đã có biên 900).

- [ ] **Step 4: Chạy test, xác nhận pass**

Run: `pnpm exec tsx --test src/lib/publish/shopify-variant-quota-source.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/publish/shopify-variant-quota-source.ts src/lib/publish/shopify-variant-quota-source.test.ts
git commit -m "feat(publish): load Shopify variant quota snapshot and reservations"
```

---

### Task 3: Route publish — chặn hoặc hẹn giờ

**Files:**
- Modify: `src/app/api/wizard/drafts/[id]/publish/route.ts`
- Modify: `src/app/api/wizard/drafts/[id]/publish/variant-limit-response.ts`
- Test: `src/app/api/wizard/drafts/[id]/publish/variant-quota-source.test.ts`

**Interfaces:**
- Consumes: `countVariantsToPublish`, `VARIANT_QUOTA_SCHEDULED_REASON`, `VariantQuotaView`, `formatQuotaTime` (Task 1); `loadStoreVariantQuotaSnapshot`, `evaluateStoreVariantQuota` (Task 2).
- Produces (API contract cho Task 6):
  - Request body: `{ priceUsd?: number | string | null; acceptSchedule?: boolean }`
  - 200: `{ listings, variantQuota: VariantQuotaView, scheduledFor: string | null }`
  - 409 `{ code: "SHOPIFY_VARIANT_QUOTA_EXCEEDED", error, variantQuota }` khi cần hẹn mà client chưa `acceptSchedule`
  - 422 `{ code: "SHOPIFY_VARIANT_QUOTA_TOO_LARGE", error, variantQuota }` khi draft > 900 variant
  - `variantQuotaRejectedBody(view: VariantQuotaView)` trong `variant-limit-response.ts`

- [ ] **Step 1: Viết test fail (unit cho body + source-contract cho route)**

```ts
// src/app/api/wizard/drafts/[id]/publish/variant-quota-source.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { variantQuotaRejectedBody } from "./variant-limit-response";

const routeSource = readFileSync("src/app/api/wizard/drafts/[id]/publish/route.ts", "utf8");

const view = {
  applies: true,
  checkFailed: false,
  totalVariants: 54779,
  budget: 900,
  needed: 552,
  used: 900,
  remaining: 0,
  resetAt: "2026-09-30T12:41:01.000Z",
  decision: "SCHEDULE" as const,
  scheduledFor: "2026-09-30T12:51:01.000Z",
};

describe("variantQuotaRejectedBody", () => {
  it("explains the schedule slot for exhausted quota", () => {
    const body = variantQuotaRejectedBody(view);
    assert.equal(body.code, "SHOPIFY_VARIANT_QUOTA_EXCEEDED");
    assert.match(body.error, /còn ~0\/900/);
    assert.match(body.error, /cần 552/);
    assert.match(body.error, /19:51 30\/09/);
  });

  it("asks to split drafts larger than the budget", () => {
    const body = variantQuotaRejectedBody({ ...view, decision: "TOO_LARGE", needed: 1200, scheduledFor: null });
    assert.equal(body.code, "SHOPIFY_VARIANT_QUOTA_TOO_LARGE");
    assert.match(body.error, /1200/);
  });
});

describe("publish route quota contract", () => {
  it("serializes quota decisions per store inside the publish transaction", () => {
    assert.match(routeSource, /hashtext\('shopify-variant-quota'\)/);
    assert.match(routeSource, /evaluateStoreVariantQuota\(\{\s*db: tx/);
  });

  it("only schedules when the client accepted the schedule", () => {
    assert.match(routeSource, /quota\.decision === "SCHEDULE" && !body\.acceptSchedule/);
  });

  it("writes the schedule to jobs and the outbox", () => {
    assert.match(routeSource, /reasonCode: VARIANT_QUOTA_SCHEDULED_REASON/);
    assert.match(routeSource, /nextAttemptAt: input\.scheduledFor \?\? new Date\(\)/);
  });
});
```

- [ ] **Step 2: Chạy test, xác nhận fail**

Run: `pnpm exec tsx --test 'src/app/api/wizard/drafts/[id]/publish/variant-quota-source.test.ts'`
Expected: FAIL — `variantQuotaRejectedBody` chưa export.

- [ ] **Step 3: Thêm body lỗi vào `variant-limit-response.ts`**

```ts
// thêm import ở đầu file
import { formatQuotaTime, type VariantQuotaView } from "@/lib/publish/shopify-variant-quota";

// thêm cuối file
export function variantQuotaRejectedBody(view: VariantQuotaView) {
  if (view.decision === "TOO_LARGE") {
    return {
      code: "SHOPIFY_VARIANT_QUOTA_TOO_LARGE" as const,
      error: `Draft cần ${view.needed} variant, vượt quota ${view.budget} variant/ngày của Shopify. Hãy bớt màu/size hoặc tách draft.`,
      variantQuota: view,
    };
  }
  const slot = view.scheduledFor ? formatQuotaTime(view.scheduledFor) : "khi quota reset";
  return {
    code: "SHOPIFY_VARIANT_QUOTA_EXCEEDED" as const,
    error: `Store đã gần hết quota tạo variant của Shopify (còn ~${view.remaining}/${view.budget}, draft cần ${view.needed}). Có thể hẹn publish lúc ${slot}.`,
    variantQuota: view,
  };
}
```

- [ ] **Step 4: Sửa route**

4a. Import ở đầu `route.ts` (nhóm `@/`):

```ts
import {
  countVariantsToPublish,
  VARIANT_QUOTA_SCHEDULED_REASON,
  type VariantQuotaView,
} from "@/lib/publish/shopify-variant-quota";
import {
  evaluateStoreVariantQuota,
  loadStoreVariantQuotaSnapshot,
} from "@/lib/publish/shopify-variant-quota-source";
```

và thêm `variantQuotaRejectedBody` vào import từ `./variant-limit-response`.

4b. Thêm error class cạnh `DraftChangedDuringPublishError`:

```ts
class VariantQuotaRejectedError extends Error {
  constructor(public readonly view: VariantQuotaView) {
    super("Shopify variant quota rejected publish");
  }
}
```

4c. `createPublishAttemptForListing` nhận thêm `scheduledFor: Date | null`. Trong `publishJob.createMany`, thêm vào **cả hai** job:

```ts
...(input.scheduledFor
  ? { reasonCode: VARIANT_QUOTA_SCHEDULED_REASON, nextRetryAt: input.scheduledFor }
  : {}),
```

(Job nào `status` là `SUCCEEDED` do carry-forward thì không gắn cờ: bọc bằng `shopifyStatus !== "SUCCEEDED" && input.scheduledFor` / `printifyStatus !== "SUCCEEDED" && input.scheduledFor`.)

Và outbox:

```ts
await input.tx.publishOutbox.create({
  data: {
    listingId: input.listing.id,
    draftId: input.draftId,
    tenantId: input.tenantId,
    publishAttemptId: attempt.id,
    nextAttemptAt: input.scheduledFor ?? new Date(),
  },
});
```

Truyền `scheduledFor` ở **cả 4** chỗ gọi `createPublishAttemptForListing`.

4d. Body type: `{ priceUsd?: number | string | null; acceptSchedule?: boolean }`.

4e. Mở rộng `listings.select` trong query draft đầu handler:

```ts
listings: {
  select: {
    status: true,
    activePublishAttemptId: true,
    wizardDraftDesignId: true,
    wizardDraftDesignPairId: true,
    publishJobs: { select: { status: true } },
  },
},
```

4f. Sau đoạn check `variantPreflight.selectedCount === 0`, trước transaction:

```ts
const variantsToPublish = countVariantsToPublish(variantPreflight.unitResults, draft.listings);
const quotaNow = new Date();
const quotaSnapshot = await loadStoreVariantQuotaSnapshot(draft.storeId, quotaNow);
let variantQuota: VariantQuotaView | null = null;
let scheduledFor: Date | null = null;
```

4g. Trong transaction, ngay sau check `lockedDraft`:

```ts
await tx.$executeRaw(
  Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('shopify-variant-quota'), hashtext(${draft.storeId}))`,
);
const quota = await evaluateStoreVariantQuota({
  db: tx,
  storeId: draft.storeId,
  needed: variantsToPublish,
  now: quotaNow,
  snapshot: quotaSnapshot,
});
if (quota.decision === "TOO_LARGE") throw new VariantQuotaRejectedError(quota);
if (quota.decision === "SCHEDULE" && !body.acceptSchedule) {
  throw new VariantQuotaRejectedError(quota);
}
variantQuota = quota;
scheduledFor = quota.scheduledFor ? new Date(quota.scheduledFor) : null;
```

Thứ tự khoá luôn là draft → store ở mọi request, nên không có deadlock.

4h. Trong `catch` của transaction:

```ts
if (error instanceof VariantQuotaRejectedError) {
  return NextResponse.json(variantQuotaRejectedBody(error.view), {
    status: error.view.decision === "TOO_LARGE" ? 422 : 409,
  });
}
```

4i. Response cuối: `return NextResponse.json({ listings, variantQuota, scheduledFor: scheduledFor?.toISOString() ?? null });`

- [ ] **Step 5: Chạy test**

Run: `pnpm exec tsx --test 'src/app/api/wizard/drafts/[id]/publish/variant-quota-source.test.ts'`
Expected: PASS.

Run: `pnpm exec tsc --noEmit -p . 2>&1 | grep -E "publish/route.ts|variant-limit-response|shopify-variant-quota"`
Expected: không có dòng nào (repo có lỗi TS cũ ở file khác — chỉ xét file vừa sửa).

- [ ] **Step 6: Commit**

```bash
git add 'src/app/api/wizard/drafts/[id]/publish'
git commit -m "feat(publish): gate wizard publish on Shopify variant quota"
```

---

### Task 4: Worker xoá cờ hẹn khi attempt bắt đầu chạy

**Files:**
- Modify: `src/lib/jobs/workers/publish-worker.ts` (hàm `preparePublishAttemptForRun`)
- Test: `src/lib/jobs/workers/publish-worker-quota-source.test.ts`

**Interfaces:**
- Consumes: `VARIANT_QUOTA_SCHEDULED_REASON` (Task 1).

Lý do: khi outbox đến hạn, job chạy như bình thường. Nhưng nếu job lỗi sớm, trước khi worker kịp reset `reasonCode`, thì job PRINTIFY vẫn còn cờ hẹn. Khi đó Task 2 sẽ đếm nhầm nó là "đã hẹn" thay vì "đang chạy". Xoá cờ tại một điểm duy nhất cho chắc.

- [ ] **Step 1: Viết test fail**

```ts
// src/lib/jobs/workers/publish-worker-quota-source.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync("src/lib/jobs/workers/publish-worker.ts", "utf8");

describe("publish worker quota schedule", () => {
  it("clears the quota schedule marker when an attempt starts running", () => {
    const start = source.indexOf("async function preparePublishAttemptForRun");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    assert.match(body, /reasonCode: VARIANT_QUOTA_SCHEDULED_REASON/);
    assert.match(body, /data: \{ reasonCode: null, nextRetryAt: null \}/);
  });
});
```

- [ ] **Step 2: Chạy test, xác nhận fail**

Run: `pnpm exec tsx --test src/lib/jobs/workers/publish-worker-quota-source.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Import (nhóm `@/`): `import { VARIANT_QUOTA_SCHEDULED_REASON } from "@/lib/publish/shopify-variant-quota";`

Trong `preparePublishAttemptForRun`, ngay sau `tx.publishAttempt.updateMany({ ... status: "RUNNING" ... })`:

```ts
await tx.publishJob.updateMany({
  where: {
    publishAttemptId: input.publishAttemptId,
    reasonCode: VARIANT_QUOTA_SCHEDULED_REASON,
  },
  data: { reasonCode: null, nextRetryAt: null },
});
```

- [ ] **Step 4: Chạy test, pass**

Run: `pnpm exec tsx --test src/lib/jobs/workers/publish-worker-quota-source.test.ts src/lib/jobs/workers/publish-worker.test.ts`
Expected: PASS (test cũ không vỡ).

- [ ] **Step 5: Commit**

```bash
git add src/lib/jobs/workers/publish-worker.ts src/lib/jobs/workers/publish-worker-quota-source.test.ts
git commit -m "fix(publish): clear quota schedule marker when attempt runs"
```

---

### Task 5: GET draft trả `variantQuota` (chỉ khi `?expand=quota`)

**Files:**
- Modify: `src/app/api/wizard/drafts/[id]/route.ts`
- Modify: `src/app/(authed)/wizard/[draftId]/layout.tsx:43`
- Modify: `src/lib/wizard/use-wizard-store.ts` (interface `DraftData`)
- Test: `src/app/api/wizard/drafts/[id]/variant-quota-expand-source.test.ts`

**Interfaces:**
- Consumes: `countVariantsToPublish`, `VariantQuotaView` (Task 1); `loadStoreVariantQuotaSnapshot`, `evaluateStoreVariantQuota` (Task 2).
- Produces: `draft.variantQuota?: VariantQuotaView` trong wizard store (Task 6 đọc).

Chỉ tính khi có `expand=quota`, vì step-5 poll GET này mỗi 3 giây mà không kèm expand. Nếu tính quota ở mọi request thì mỗi lần poll sẽ gọi Shopify.

- [ ] **Step 1: Viết test fail**

```ts
// src/app/api/wizard/drafts/[id]/variant-quota-expand-source.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const route = readFileSync("src/app/api/wizard/drafts/[id]/route.ts", "utf8");
const layout = readFileSync("src/app/(authed)/wizard/[draftId]/layout.tsx", "utf8");

describe("draft GET variant quota", () => {
  it("computes quota only when expand=quota", () => {
    assert.match(route, /expandSet\.has\("quota"\)/);
    assert.match(route, /response\.variantQuota = variantQuota/);
  });

  it("step-5 layout requests sizes and quota", () => {
    assert.match(layout, /isStep5 \? "sizes,quota" : undefined/);
  });
});
```

- [ ] **Step 2: Chạy test, fail**

Run: `pnpm exec tsx --test 'src/app/api/wizard/drafts/[id]/variant-quota-expand-source.test.ts'`
Expected: FAIL.

- [ ] **Step 3: Implement**

`route.ts` — import:

```ts
import { prisma } from "@/lib/db";
import { countVariantsToPublish, type VariantQuotaView } from "@/lib/publish/shopify-variant-quota";
import {
  evaluateStoreVariantQuota,
  loadStoreVariantQuotaSnapshot,
} from "@/lib/publish/shopify-variant-quota-source";
```

(nếu `prisma` đã được import thì dùng lại binding đó.) Sau khối `variantPreflight`:

```ts
let variantQuota: VariantQuotaView | undefined;
if (expandSet.has("quota") && draft.storeId && variantPreflight) {
  const now = new Date();
  const snapshot = await loadStoreVariantQuotaSnapshot(draft.storeId, now);
  variantQuota = await evaluateStoreVariantQuota({
    db: prisma,
    storeId: draft.storeId,
    needed: countVariantsToPublish(variantPreflight.unitResults, draft.listings),
    now,
    snapshot,
  });
}
```

Sau khi dựng `response`: `if (variantQuota) response.variantQuota = variantQuota;`

`layout.tsx:43`: `loadDraft(draftId, isStep5 ? "sizes,quota" : undefined);`

`use-wizard-store.ts` — trong `interface DraftData` thêm `variantQuota?: VariantQuotaView;` và import type từ `@/lib/publish/shopify-variant-quota`. `loadDraft` đã spread phần còn lại vào `draft`, không cần sửa thêm.

- [ ] **Step 4: Chạy test, pass**

Run: `pnpm exec tsx --test 'src/app/api/wizard/drafts/[id]/variant-quota-expand-source.test.ts'`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add 'src/app/api/wizard/drafts/[id]/route.ts' 'src/app/api/wizard/drafts/[id]/variant-quota-expand-source.test.ts' 'src/app/(authed)/wizard/[draftId]/layout.tsx' src/lib/wizard/use-wizard-store.ts
git commit -m "feat(wizard): expose Shopify variant quota on step-5 draft load"
```

---

### Task 6: Step-5 — banner quota, nút hẹn publish, trạng thái đã hẹn

**Files:**
- Create: `src/app/(authed)/wizard/[draftId]/step-5/variant-quota-notice.tsx`
- Modify: `src/app/(authed)/wizard/[draftId]/step-5/page.tsx`
- Test: `src/app/(authed)/wizard/[draftId]/step-5-quota-source.test.ts`

**Interfaces:**
- Consumes: `draft.variantQuota` (Task 5), API contract (Task 3), `VARIANT_QUOTA_SCHEDULED_REASON`, `formatQuotaTime` (Task 1).

Hành vi:

| `variantQuota` | UI |
|---|---|
| không có / `applies=false` / `checkFailed=false` | Không hiện gì, nút như cũ |
| `checkFailed=true` | Dòng nhỏ xám "Không kiểm tra được quota Shopify — vẫn có thể publish" |
| `decision=NOW`, `applies=true` | Dòng nhỏ "Quota Shopify hôm nay: còn ~X/900 variant, draft cần Y" |
| `decision=SCHEDULE` | Banner vàng "Store đã gần hết quota tạo variant của Shopify (còn ~X/900, draft cần Y). Mở lại lúc HH:mm dd/MM." + nút đổi thành **"Hẹn publish lúc HH:mm dd/MM"** |
| `decision=TOO_LARGE` | Banner đỏ "Draft cần Y variant, vượt 900/ngày. Bớt màu/size hoặc tách draft." + nút disabled |
| listing có job `PENDING` + `reasonCode=SHOPIFY_VARIANT_QUOTA_SCHEDULED` | Log "Đã hẹn publish lúc HH:mm dd/MM (chờ quota Shopify)"; nút "Đã hẹn publish lúc …" (disabled) |

- [ ] **Step 1: Viết test fail**

```ts
// src/app/(authed)/wizard/[draftId]/step-5-quota-source.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const page = readFileSync("src/app/(authed)/wizard/[draftId]/step-5/page.tsx", "utf8");
const notice = readFileSync("src/app/(authed)/wizard/[draftId]/step-5/variant-quota-notice.tsx", "utf8");

describe("step-5 variant quota UI", () => {
  it("renders the quota notice from the draft", () => {
    assert.match(page, /<VariantQuotaNotice quota=\{variantQuota\}/);
    assert.match(notice, /Hẹn publish|Mở lại lúc/);
  });

  it("sends acceptSchedule only when the quota decision is SCHEDULE", () => {
    assert.match(page, /acceptSchedule: variantQuota\?\.decision === "SCHEDULE"/);
  });

  it("labels the publish button with the scheduled slot", () => {
    assert.match(page, /`Hẹn publish lúc \$\{formatQuotaTime\(/);
  });

  it("shows scheduled jobs as scheduled instead of publishing", () => {
    assert.match(page, /job\.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON/);
    assert.match(page, /Đã hẹn publish lúc/);
  });

  it("handles 409 quota responses by refreshing quota state", () => {
    assert.match(page, /SHOPIFY_VARIANT_QUOTA_EXCEEDED/);
  });

  it("polls slowly when only scheduled jobs remain", () => {
    assert.match(page, /onlyScheduled \? 60_000 : 3000/);
  });
});
```

- [ ] **Step 2: Chạy test, fail**

Run: `pnpm exec tsx --test 'src/app/(authed)/wizard/[draftId]/step-5-quota-source.test.ts'`
Expected: FAIL.

- [ ] **Step 3: Tạo component**

```tsx
// src/app/(authed)/wizard/[draftId]/step-5/variant-quota-notice.tsx
"use client";

import { AlertTriangle, Clock } from "lucide-react";
import { formatQuotaTime, type VariantQuotaView } from "@/lib/publish/shopify-variant-quota";

export function VariantQuotaNotice({ quota }: { quota: VariantQuotaView | null | undefined }) {
  if (!quota) return null;
  if (quota.checkFailed) {
    return (
      <p style={{ fontSize: "0.75rem", opacity: 0.7, marginTop: 10 }}>
        Không kiểm tra được quota Shopify — vẫn có thể publish.
      </p>
    );
  }
  if (!quota.applies) return null;

  if (quota.decision === "NOW") {
    return (
      <p style={{ fontSize: "0.75rem", opacity: 0.75, marginTop: 10 }}>
        Quota Shopify hôm nay: còn ~{quota.remaining}/{quota.budget} variant, draft cần {quota.needed}.
      </p>
    );
  }

  const isTooLarge = quota.decision === "TOO_LARGE";
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        gap: 8,
        alignItems: "flex-start",
        marginTop: 12,
        padding: "10px 12px",
        borderRadius: 10,
        fontSize: "0.8rem",
        background: isTooLarge ? "rgba(239,68,68,0.10)" : "rgba(245,158,11,0.12)",
        color: isTooLarge ? "var(--color-error)" : "#b45309",
      }}
    >
      {isTooLarge ? <AlertTriangle size={16} /> : <Clock size={16} />}
      <span>
        {isTooLarge
          ? `Draft cần ${quota.needed} variant, vượt quota ${quota.budget} variant/ngày của Shopify. Hãy bớt màu/size hoặc tách draft.`
          : `Store đã gần hết quota tạo variant của Shopify (còn ~${quota.remaining}/${quota.budget}, draft cần ${quota.needed}). Mở lại lúc ${
              quota.scheduledFor ? formatQuotaTime(quota.scheduledFor) : "khi quota reset"
            } — bấm "Hẹn publish" để hệ thống tự chạy.`}
      </span>
    </div>
  );
}
```

- [ ] **Step 4: Sửa `page.tsx`**

4a. Import:

```ts
import { formatQuotaTime, VARIANT_QUOTA_SCHEDULED_REASON, type VariantQuotaView } from "@/lib/publish/shopify-variant-quota";
import { VariantQuotaNotice } from "./variant-quota-notice";
```

4b. `PersistedPublishJob` thêm `reasonCode?: string | null` nếu chưa có (GET đã trả field này). Trong `jobToPublishLog`, trước nhánh `RETRY_SCHEDULED`:

```ts
if (status === "PENDING" && job.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON && job.nextRetryAt) {
  return {
    stage: "SCHEDULED",
    message: `Đã hẹn publish lúc ${formatQuotaTime(job.nextRetryAt)} (chờ quota Shopify).`,
    status: "pending",
  };
}
```

Vì job `PENDING` đã được tính là running, listing sẽ ở trạng thái `PUBLISHING`. Chỉ đổi phần log hiển thị. Ghi nhận thêm `scheduledFor` vào `PublishDesignState` (`scheduledFor?: string | null`), lấy từ job hẹn trong `publishStateFromPersistedListing`.

4c. State quota trong component, lấy từ store và cập nhật từ response publish:

```ts
const [variantQuota, setVariantQuota] = useState<VariantQuotaView | null>(null);
useEffect(() => {
  setVariantQuota(draft?.variantQuota ?? null);
}, [draft?.variantQuota]);
```

4d. `handlePublish`: body

```ts
body: JSON.stringify({
  priceUsd: requestPrice,
  acceptSchedule: variantQuota?.decision === "SCHEDULE",
}),
```

Khi `!res.ok`:

```ts
if (data.code === "SHOPIFY_VARIANT_QUOTA_EXCEEDED" || data.code === "SHOPIFY_VARIANT_QUOTA_TOO_LARGE") {
  setVariantQuota(data.variantQuota ?? null);
}
throw new Error(data.error || "Không thể khởi tạo tiến trình publish");
```

Khi ok: `setVariantQuota(data.variantQuota ?? null);` và nếu `data.scheduledFor` thì log khởi tạo mỗi listing là `{ stage: "SCHEDULED", message: \`Đã hẹn publish lúc ${formatQuotaTime(data.scheduledFor)} (chờ quota Shopify).\`, status: "pending" }` thay cho `initialLogsFromPublishResponse`.

4e. Nút:

```ts
const scheduledSlot = Object.values(publishStateByDesignId).find((state) => state.scheduledFor)?.scheduledFor ?? null;
const quotaBlocksPublish = variantQuota?.decision === "TOO_LARGE";
```

- `canPublish` thêm `&& !quotaBlocksPublish`.
- `publishButtonLabel`: ưu tiên
  - `scheduledSlot` → `` `Đã hẹn publish lúc ${formatQuotaTime(scheduledSlot)}` ``
  - `variantQuota?.decision === "SCHEDULE" && variantQuota.scheduledFor && !hasPublishingListings` → `` `Hẹn publish lúc ${formatQuotaTime(variantQuota.scheduledFor)}` ``
  - còn lại giữ nguyên.
- Icon: khi có `scheduledSlot` hoặc đang hẹn thì dùng `Clock` (import từ `lucide-react`) thay cho spinner.
- Ngay trên `<button>`: `<VariantQuotaNotice quota={variantQuota} />`.

4f. Poll: trong effect `pollPersistedPublishState`, tính

```ts
const onlyScheduled = Object.values(publishStateByDesignIdRef.current).every(
  (state) => state.status !== "PUBLISHING" || Boolean(state.scheduledFor),
);
timeoutId = setTimeout(pollPersistedPublishState, onlyScheduled ? 60_000 : 3000);
```

(Thêm `publishStateByDesignIdRef` = `useRef` đồng bộ với state, vì effect không phụ thuộc vào state đó.)

- [ ] **Step 5: Chạy test**

Run: `pnpm exec tsx --test 'src/app/(authed)/wizard/[draftId]/step-5-quota-source.test.ts' 'src/app/(authed)/wizard/[draftId]/step-5-source.test.ts'`
Expected: PASS cả test mới và test cũ.

- [ ] **Step 6: Kiểm tra bằng mắt (local dev)**

Chạy `pnpm dev` rồi mở step-5 của một draft trên store dưới 50k variant. Kỳ vọng không có banner và publish như cũ. Sau đó tạm set `SHOPIFY_VARIANT_QUOTA_STORE_THRESHOLD` = 0 **trong code local, không commit** để xem banner SCHEDULE. Xong thì trả hằng số về như cũ.

- [ ] **Step 7: Commit**

```bash
git add 'src/app/(authed)/wizard/[draftId]/step-5'
git add 'src/app/(authed)/wizard/[draftId]/step-5-quota-source.test.ts'
git commit -m "feat(wizard): schedule publish when Shopify variant quota is exhausted"
```

---

### Task 7: Danh sách wizard hiển thị "Hẹn publish"

**Files:**
- Modify: `src/app/(authed)/wizard/WizardListClient.tsx` (hàm tính status của draft, gần các nhánh `PUBLISHING` và `QUEUED_SHOPIFY`)
- Test: `src/app/(authed)/wizard/WizardListClient-quota-source.test.ts`

**Interfaces:**
- Consumes: `VARIANT_QUOTA_SCHEDULED_REASON`, `formatQuotaTime` (Task 1). `listDrafts` đã select `reasonCode` và `nextRetryAt` của publishJobs, không cần sửa query.

- [ ] **Step 1: Viết test fail**

```ts
// src/app/(authed)/wizard/WizardListClient-quota-source.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync("src/app/(authed)/wizard/WizardListClient.tsx", "utf8");

describe("wizard list quota schedule", () => {
  it("shows a scheduled badge for quota-scheduled drafts", () => {
    assert.match(source, /SCHEDULED_PUBLISH: \{ label: "Hẹn publish"/);
    assert.match(source, /job\.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON/);
    assert.match(source, /subLabel: `Lúc \$\{formatQuotaTime\(/);
  });
});
```

- [ ] **Step 2: Chạy test, fail**

Run: `pnpm exec tsx --test 'src/app/(authed)/wizard/WizardListClient-quota-source.test.ts'`
Expected: FAIL.

- [ ] **Step 3: Implement**

- Import `formatQuotaTime`, `VARIANT_QUOTA_SCHEDULED_REASON` từ `@/lib/publish/shopify-variant-quota`.
- Trong map status (cùng chỗ với `PUBLISHING: { label: "Đang publish Printify", ... }`) thêm:
  `SCHEDULED_PUBLISH: { label: "Hẹn publish", color: "#2563eb", bg: "rgba(37,99,235,0.12)" },`
- Trong hàm tính status, **trước** nhánh `if (hasRunningJob || ...PUBLISHING)`:

```ts
const scheduledJob = listings
  .flatMap((listing) => listing.publishJobs ?? [])
  .find(
    (job) =>
      job.status === "PENDING" &&
      job.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON &&
      Boolean(job.nextRetryAt),
  );
if (scheduledJob?.nextRetryAt) {
  return {
    key: "SCHEDULED_PUBLISH",
    subLabel: `Lúc ${formatQuotaTime(String(scheduledJob.nextRetryAt))}`,
    complete: false,
    running: true,
    failed: false,
  };
}
```

(Kiểm tra type của `publishJobs` trong file. Nếu thiếu `reasonCode` hoặc `nextRetryAt` thì thêm vào type local.)

- [ ] **Step 4: Chạy test**

Run: `pnpm exec tsx --test 'src/app/(authed)/wizard/WizardListClient-quota-source.test.ts' 'src/app/(authed)/wizard/WizardListClient-source.test.ts'`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add 'src/app/(authed)/wizard/WizardListClient.tsx' 'src/app/(authed)/wizard/WizardListClient-quota-source.test.ts'
git commit -m "feat(wizard): show quota-scheduled publish in wizard list"
```

---

### Task 8: Lịch check Shopify dày ở mấy phút đầu

> Vai trò: **lưới an toàn** cho webhook ở Task 10. Webhook là đường chính để phát hiện product mới. Task này bảo đảm rằng khi webhook trễ hoặc không tới, listing vẫn xong trong khoảng 1–2 phút, thay vì trễ 5–10 phút như hiện tại.

**Files:**
- Modify: `src/lib/publish/worker.ts` (các hằng số `SHOPIFY_EXTERNAL_*_DELAY_MS` và `getPrintifyShopifyReconcileDelayMs`)
- Test: `src/lib/publish/worker.test.ts` (sửa test `getPrintifyShopifyReconcileDelayMs` hiện có)

**Interfaces:**
- Produces: `getPrintifyShopifyReconcileDelayMs(completedChecks: number): number` (giữ nguyên chữ ký).

Số liệu draft #u3hbuy: Printify tạo product trên Shopify sau khoảng 1–3,5 phút. Lịch check hiện tại là 3 → 5 → 10 phút, nên có listing bị trễ thêm khoảng 6 phút (ví dụ Namasleigh). Lịch mới: 60s, 45s, 45s, 60s, 90s, 120s, 300s, sau đó mỗi 10 phút (`SHOPIFY_EXTERNAL_RETRY_DELAY_MS`, vẫn chỉnh được qua env). 7 lần check đầu nằm trong khoảng 12 phút.

- [ ] **Step 1: Sửa test cho fail**

Thay các assert trong test hiện có:

```ts
assert.equal(getPrintifyShopifyReconcileDelayMs(0), 60_000);
assert.equal(getPrintifyShopifyReconcileDelayMs(1), 45_000);
assert.equal(getPrintifyShopifyReconcileDelayMs(2), 45_000);
assert.equal(getPrintifyShopifyReconcileDelayMs(3), 60_000);
assert.equal(getPrintifyShopifyReconcileDelayMs(4), 90_000);
assert.equal(getPrintifyShopifyReconcileDelayMs(5), 120_000);
assert.equal(getPrintifyShopifyReconcileDelayMs(6), 300_000);
assert.equal(getPrintifyShopifyReconcileDelayMs(7), 10 * 60_000);
assert.equal(getPrintifyShopifyReconcileDelayMs(20), 10 * 60_000);
```

- [ ] **Step 2: Chạy test, fail**

Run: `pnpm exec tsx --test src/lib/publish/worker.test.ts`
Expected: FAIL ở test delay (`180000 !== 60000`).

- [ ] **Step 3: Implement**

Xoá `SHOPIFY_EXTERNAL_INITIAL_DELAY_MS` và `SHOPIFY_EXTERNAL_SECOND_DELAY_MS`. Giữ `SHOPIFY_EXTERNAL_RETRY_DELAY_MS` và `SHOPIFY_EXTERNAL_MAX_WAIT_MS`. Thêm:

```ts
const SHOPIFY_EXTERNAL_EARLY_DELAYS_MS = [60_000, 45_000, 45_000, 60_000, 90_000, 120_000, 300_000];

export function getPrintifyShopifyReconcileDelayMs(completedChecks: number): number {
  const index = Math.max(0, completedChecks);
  return SHOPIFY_EXTERNAL_EARLY_DELAYS_MS[index] ?? SHOPIFY_EXTERNAL_RETRY_DELAY_MS;
}
```

Chạy `grep -rn "SHOPIFY_EXTERNAL_INITIAL_DELAY_MS\|SHOPIFY_EXTERNAL_SECOND_DELAY_MS" src ops .github` để chắc không còn chỗ nào dùng. Trên VPS hiện không set các env này.

- [ ] **Step 4: Chạy test, pass**

Run: `pnpm exec tsx --test src/lib/publish/worker.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/publish/worker.ts src/lib/publish/worker.test.ts
git commit -m "perf(publish): check Shopify sync densely in the first minutes"
```

---

### Task 9: Bước check Shopify không giữ lock tài khoản Printify

**Files:**
- Modify: `src/lib/publish/worker.ts` (trong `runPrintifyShopifyChannelPublish`, chỗ gọi `withPrintifyMerchantLock(merchantAccountId, async (assertLock) => { ... })`)
- Test: `src/lib/publish/worker-reconcile-lock-source.test.ts`

**Interfaces:**
- Không đổi interface public.

Khi `resumeExistingPrintify` là true (tức là các lần check Shopify sau khi đã publish Printify), khối code trong lock chỉ đọc Printify: `getProduct`, và khi cần thì `recoverPrintifyProductByExactSkuSet` cộng ghi DB. Nó không gọi `publishProduct` và không ghi gì lên Printify. Nên không cần giành lock với các listing đang đẩy Printify. Log prod ngày 29/09 có rất nhiều `MerchantAccountLockUnavailableError` ở đúng các job reconcile này, mỗi lần bị bật ra là chờ 20 giây.

- [ ] **Step 1: Viết test fail**

```ts
// src/lib/publish/worker-reconcile-lock-source.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync("src/lib/publish/worker.ts", "utf8");

describe("Shopify reconcile does not hold the Printify merchant lock", () => {
  it("runs the resume path without acquiring the merchant lock", () => {
    assert.match(source, /const runPrintifyStep = resumeExistingPrintify/);
    assert.match(source, /: \(fn\) => withPrintifyMerchantLock\(merchantAccountId, fn\)/);
    assert.match(source, /await runPrintifyStep\(async \(assertLock\) =>/);
  });
});
```

- [ ] **Step 2: Chạy test, fail**

Run: `pnpm exec tsx --test src/lib/publish/worker-reconcile-lock-source.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Ngay trước `try { await withPrintifyMerchantLock(merchantAccountId, async (assertLock) => {`:

```ts
type PrintifyStep = (assertLock: () => void) => Promise<void>;
const runPrintifyStep: (fn: PrintifyStep) => Promise<void> = resumeExistingPrintify
  ? (fn) => fn(() => {})
  : (fn) => withPrintifyMerchantLock(merchantAccountId, fn);
```

Đổi dòng `await withPrintifyMerchantLock(merchantAccountId, async (assertLock) => {` thành `await runPrintifyStep(async (assertLock) => {`. Thân hàm giữ nguyên. Kiểm tra lại trong thân hàm, mọi thao tác **ghi lên Printify** (`createOrUpdatePrintifyProduct`, `publishProduct`) đều nằm trong nhánh `!resumeExistingPrintify`.

- [ ] **Step 4: Chạy test**

Run: `pnpm exec tsx --test src/lib/publish/worker-reconcile-lock-source.test.ts src/lib/publish/worker.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/publish/worker.ts src/lib/publish/worker-reconcile-lock-source.test.ts
git commit -m "perf(publish): skip Printify merchant lock for Shopify reconcile checks"
```

---

### Task 10: Webhook `products/create` → check Shopify ngay

> Vai trò: **đường chính** để biết Printify đã tạo product trên Shopify. Mục tiêu là listing được xử lý trong vài giây sau khi Shopify có product.

> **Cái nào tới trước thì dùng cái đó.** Webhook và polling cùng trỏ vào **một** delayed job check của mỗi listing, nên không có 2 lần check chạy song song:
>
> | Tình huống | Kết quả |
> |---|---|
> | Webhook tới trước giờ hẹn | `promote()` job đó, nó chạy ngay |
> | Tới giờ hẹn mà chưa có webhook | Job tự chạy như bình thường |
> | Listing đã xong, webhook tới sau | `findWaitingJobs` không còn trả listing này (không còn `WAITING_EXTERNAL`), nên không làm gì |
> | Job đang chạy thì webhook tới | `getState()` khác `delayed`, bỏ qua |
> | Check chưa khớp (product chưa đủ variant) | Worker hẹn lần check kế tiếp theo lịch ở Task 8, rồi lại chờ tín hiệu nào tới trước |

**Files:**
- Modify: `src/lib/webhooks/registration.ts` (tách hàm đăng ký topic dùng chung)
- Create: `src/lib/publish/shopify-product-webhook.ts`
- Create: `src/app/api/webhooks/shopify/products/route.ts`
- Create: `scripts/register-shopify-product-webhooks.ts`
- Modify: `src/app/api/shopify/callback/route.ts` (đăng ký webhook sau khi lưu token)
- Test: `src/lib/publish/shopify-product-webhook.test.ts`, `src/app/api/shopify/callback/webhook-registration-source.test.ts`

**Interfaces:**
- Consumes: `verifyAndLogWebhook(rawBody, headers)` từ `@/lib/webhooks/shopify` (đã có, verify HMAC bằng client secret của từng store); `getPublishQueue`, `getPublishExternalReconcileJobId` từ `@/lib/publish/queue`.
- Produces:
  - `registerWebhookTopics(client, callbackUrl, topics: string[]): Promise<{ registered: string[]; errors: string[] }>`. `registerOrderWebhooks` giữ nguyên chữ ký và gọi lại hàm này.
  - `promoteWaitingExternalReconcileForStore(storeId: string, deps?): Promise<number>`

Cách làm: **không tạo thêm job mới**. Mỗi listing đang `WAITING_EXTERNAL` đã có sẵn một delayed job, với id là `getPublishExternalReconcileJobId(input, nextRetryAt)`. Khi Shopify báo có product mới trên store, chỉ việc `promote()` các job đó cho chạy ngay. Nhờ vậy không sinh thêm chuỗi check, và không có 2 lần check chạy song song cho cùng một listing. Để một loạt webhook dồn dập không đẩy nhanh lịch backoff, mỗi attempt chỉ được promote tối đa 1 lần mỗi 30 giây (Redis `SET NX PX`).

Không cần làm gì trên dev.shopify.com. Webhook đăng ký qua API `webhookSubscriptionCreate` bằng token của từng store. Shopify không có scope riêng cho webhook, mỗi topic chỉ cần scope đọc của tài nguyên tương ứng: `PRODUCTS_CREATE` cần `read_products`, và scope này đã có trong `SHOPIFY_REQUIRED_SCOPES`.

Có 2 đường đăng ký: (a) script chạy một lần cho các store đang có (Step 6), (b) tự đăng ký mỗi khi connect hoặc reconnect store trong OAuth callback (Step 7). Đó là chỗ duy nhất lưu token (`saveShopifyConnection` trong store-service không được gọi ở đâu).

- [ ] **Step 1: Viết test fail**

```ts
// src/lib/publish/shopify-product-webhook.test.ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { promoteWaitingExternalReconcileForStore } from "./shopify-product-webhook";

function fakeDeps(jobState: string) {
  const promoted: string[] = [];
  const throttled = new Set<string>();
  return {
    promoted,
    deps: {
      findWaitingJobs: async () => [
        {
          publishAttemptId: "att-1",
          nextRetryAt: new Date("2026-09-30T10:00:00Z"),
          listing: { id: "lst-1", tenantId: "t-1", wizardDraftId: "d-1", activePublishAttemptId: "att-1" },
        },
        {
          publishAttemptId: "att-stale",
          nextRetryAt: new Date("2026-09-30T10:00:00Z"),
          listing: { id: "lst-2", tenantId: "t-1", wizardDraftId: "d-1", activePublishAttemptId: "att-new" },
        },
      ],
      getJob: async (jobId: string) => ({
        getState: async () => jobState,
        promote: async () => {
          promoted.push(jobId);
        },
      }),
      acquireThrottle: async (key: string) => {
        if (throttled.has(key)) return false;
        throttled.add(key);
        return true;
      },
    },
  };
}

describe("promoteWaitingExternalReconcileForStore", () => {
  it("promotes the delayed reconcile job of active attempts only", async () => {
    const { deps, promoted } = fakeDeps("delayed");
    const count = await promoteWaitingExternalReconcileForStore("store-1", deps);
    assert.equal(count, 1);
    assert.deepEqual(promoted, [
      `publish-lst-1-att-1-shopify-external-${new Date("2026-09-30T10:00:00Z").getTime()}`,
    ]);
  });

  it("does not promote jobs that are not delayed", async () => {
    const { deps, promoted } = fakeDeps("active");
    assert.equal(await promoteWaitingExternalReconcileForStore("store-1", deps), 0);
    assert.deepEqual(promoted, []);
  });

  it("throttles repeated webhooks for the same attempt", async () => {
    const { deps, promoted } = fakeDeps("delayed");
    await promoteWaitingExternalReconcileForStore("store-1", deps);
    await promoteWaitingExternalReconcileForStore("store-1", deps);
    assert.equal(promoted.length, 1);
  });
});
```

- [ ] **Step 2: Chạy test, fail**

Run: `pnpm exec tsx --test src/lib/publish/shopify-product-webhook.test.ts`
Expected: FAIL, module chưa tồn tại.

- [ ] **Step 3: Implement module**

```ts
// src/lib/publish/shopify-product-webhook.ts
import Redis from "ioredis";
import { prisma } from "@/lib/db";
import { getPublishExternalReconcileJobId, getPublishQueue } from "@/lib/publish/queue";

const PROMOTE_THROTTLE_MS = 30_000;
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

type WaitingJob = {
  publishAttemptId: string | null;
  nextRetryAt: Date | null;
  listing: {
    id: string;
    tenantId: string;
    wizardDraftId: string | null;
    activePublishAttemptId: string | null;
  };
};

type PromotableJob = { getState(): Promise<string>; promote(): Promise<void> };

export type PromoteDeps = {
  findWaitingJobs(storeId: string): Promise<WaitingJob[]>;
  getJob(jobId: string): Promise<PromotableJob | null | undefined>;
  acquireThrottle(key: string): Promise<boolean>;
};

let throttleRedis: Redis | null = null;

const defaultDeps: PromoteDeps = {
  findWaitingJobs: (storeId) =>
    prisma.publishJob.findMany({
      where: {
        stage: "SHOPIFY",
        status: "WAITING_EXTERNAL",
        publishAttemptId: { not: null },
        attempt: { status: { in: ["PENDING", "RUNNING"] } },
        listing: { storeId },
      },
      select: {
        publishAttemptId: true,
        nextRetryAt: true,
        listing: {
          select: { id: true, tenantId: true, wizardDraftId: true, activePublishAttemptId: true },
        },
      },
    }),
  getJob: (jobId) => getPublishQueue().getJob(jobId),
  acquireThrottle: async (key) => {
    throttleRedis ??= new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    const result = await throttleRedis.set(key, "1", "PX", PROMOTE_THROTTLE_MS, "NX");
    return result === "OK";
  },
};

export async function promoteWaitingExternalReconcileForStore(
  storeId: string,
  deps: PromoteDeps = defaultDeps,
): Promise<number> {
  const waitingJobs = await deps.findWaitingJobs(storeId);
  let promoted = 0;
  for (const waiting of waitingJobs) {
    const { publishAttemptId, nextRetryAt, listing } = waiting;
    if (!publishAttemptId || !nextRetryAt || !listing.wizardDraftId) continue;
    if (listing.activePublishAttemptId !== publishAttemptId) continue;

    const jobId = getPublishExternalReconcileJobId(
      { listingId: listing.id, publishAttemptId },
      nextRetryAt,
    );
    const job = await deps.getJob(jobId);
    if (!job || (await job.getState()) !== "delayed") continue;
    if (!(await deps.acquireThrottle(`publish:webhook-promote:${publishAttemptId}`))) continue;

    await job.promote();
    promoted += 1;
  }
  return promoted;
}
```

- [ ] **Step 4: Route nhận webhook**

```ts
// src/app/api/webhooks/shopify/products/route.ts
/**
 * POST /api/webhooks/shopify/products
 * Receives products/create → runs pending Shopify reconcile checks for that store now.
 */

import { NextResponse } from "next/server";
import { promoteWaitingExternalReconcileForStore } from "@/lib/publish/shopify-product-webhook";
import { verifyAndLogWebhook } from "@/lib/webhooks/shopify";

export async function POST(request: Request) {
  const rawBody = Buffer.from(await request.arrayBuffer());
  const result = await verifyAndLogWebhook(rawBody, request.headers);
  if (!result.valid) {
    return NextResponse.json({ error: "Invalid webhook" }, { status: 401 });
  }
  if (!result.storeId) {
    return NextResponse.json({ error: "Store context missing" }, { status: 400 });
  }
  if (result.topic === "products/create") {
    try {
      await promoteWaitingExternalReconcileForStore(result.storeId);
    } catch (error) {
      console.error("[Webhook/products] Failed to promote reconcile jobs", {
        storeId: result.storeId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return NextResponse.json({ ok: true });
}
```

Luôn trả 200 sau khi verify xong, kể cả khi promote lỗi, vì polling (Task 8) vẫn chạy làm lưới an toàn. Nếu trả lỗi thì Shopify sẽ retry và có thể tự tắt webhook.

- [ ] **Step 5: Tách hàm đăng ký topic**

Trong `src/lib/webhooks/registration.ts`, chuyển vòng lặp hiện tại sang:

```ts
export async function registerWebhookTopics(
  shopifyClient: ShopifyClient,
  callbackUrl: string,
  topics: readonly string[],
): Promise<{ registered: string[]; errors: string[] }> {
  // Thân hàm = vòng lặp `for (const topic of WEBHOOK_TOPICS)` hiện có, thay WEBHOOK_TOPICS bằng topics.
}

export async function registerOrderWebhooks(shopifyClient: ShopifyClient, callbackBaseUrl: string) {
  return registerWebhookTopics(
    shopifyClient,
    `${callbackBaseUrl}/api/webhooks/shopify/orders`,
    WEBHOOK_TOPICS,
  );
}

export async function registerProductCreateWebhook(
  shopifyClient: ShopifyClient,
  callbackBaseUrl: string,
) {
  return registerWebhookTopics(
    shopifyClient,
    `${callbackBaseUrl}/api/webhooks/shopify/products`,
    ["PRODUCTS_CREATE"],
  );
}
```

- [ ] **Step 6: Script đăng ký cho mọi store**

```ts
// scripts/register-shopify-product-webhooks.ts
// Usage: pnpm exec tsx scripts/register-shopify-product-webhooks.ts [--dry-run]
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { ShopifyClient } from "@/lib/shopify/client";
import { registerProductCreateWebhook } from "@/lib/webhooks/registration";

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (!baseUrl) throw new Error("NEXT_PUBLIC_APP_URL is required");
  const stores = await prisma.store.findMany({
    where: { deletedAt: null, credentials: { shopifyTokenEncrypted: { not: null } } },
    select: { id: true, name: true, shopifyDomain: true, credentials: { select: { shopifyTokenEncrypted: true } } },
  });
  for (const store of stores) {
    if (dryRun) {
      console.log(`[dry-run] ${store.name} → ${baseUrl}/api/webhooks/shopify/products`);
      continue;
    }
    const client = new ShopifyClient(store.shopifyDomain, decrypt(store.credentials!.shopifyTokenEncrypted!));
    const result = await registerProductCreateWebhook(client, baseUrl);
    console.log(store.name, JSON.stringify(result));
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
```

**Chạy script trên prod là thao tác ghi ra ngoài** (tạo webhook trên các store Shopify). Chỉ chạy sau khi deploy route, và chỉ khi mày đồng ý. Chạy `--dry-run` trước.

- [ ] **Step 7: Đăng ký webhook khi connect store**

Test source-contract trước:

```ts
// src/app/api/shopify/callback/webhook-registration-source.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync("src/app/api/shopify/callback/route.ts", "utf8");

describe("Shopify OAuth callback webhook registration", () => {
  it("registers products/create after saving the token and never blocks the connect flow", () => {
    const saveAt = source.indexOf("shopifyTokenEncrypted: tokenEncrypted");
    const registerAt = source.indexOf("registerProductCreateWebhook(shopifyClient");
    assert.ok(saveAt > 0 && registerAt > saveAt);
    assert.match(source, /\[ShopifyCallback\] Webhook registration failed/);
  });
});
```

Trong `src/app/api/shopify/callback/route.ts`, import `registerProductCreateWebhook` từ `@/lib/webhooks/registration`. Ngay sau `prisma.storeCredentials.update(...)`, trước phần audit log, thêm:

```ts
try {
  const webhookBaseUrl = process.env.NEXT_PUBLIC_APP_URL || baseUrl;
  const webhookResult = await registerProductCreateWebhook(shopifyClient, webhookBaseUrl);
  if (webhookResult.errors.length > 0) {
    console.warn("[ShopifyCallback] Webhook registration failed", {
      storeId,
      errors: webhookResult.errors,
    });
  }
} catch (error) {
  console.warn("[ShopifyCallback] Webhook registration failed", {
    storeId,
    error: error instanceof Error ? error.message : String(error),
  });
}
```

Webhook lỗi thì **không** được làm hỏng việc connect store. Khi webhook không có, polling ở Task 8 vẫn bắt được, chỉ chậm hơn. Việc đăng ký là idempotent: gặp lỗi "already been taken" thì coi như thành công, nên reconnect nhiều lần không sinh webhook trùng.

- [ ] **Step 8: Chạy test**

Run: `pnpm exec tsx --test src/lib/publish/shopify-product-webhook.test.ts src/app/api/shopify/callback/webhook-registration-source.test.ts`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add src/lib/webhooks/registration.ts src/lib/publish/shopify-product-webhook.ts src/lib/publish/shopify-product-webhook.test.ts src/app/api/webhooks/shopify/products/route.ts scripts/register-shopify-product-webhooks.ts src/app/api/shopify/callback/route.ts src/app/api/shopify/callback/webhook-registration-source.test.ts
git commit -m "feat(publish): trigger Shopify reconcile from products/create webhook"
```

---

### Task 11: Kiểm tra tổng + đối chiếu dữ liệu thật (chỉ đọc)

**Files:** không sửa code.

- [ ] **Step 1: Chạy toàn bộ test liên quan**

```bash
pnpm exec tsx --test src/lib/publish/shopify-variant-quota.test.ts src/lib/publish/shopify-variant-quota-source.test.ts 'src/app/api/wizard/drafts/[id]/publish/variant-quota-source.test.ts' 'src/app/api/wizard/drafts/[id]/variant-quota-expand-source.test.ts' src/lib/jobs/workers/publish-worker-quota-source.test.ts 'src/app/(authed)/wizard/[draftId]/step-5-quota-source.test.ts' 'src/app/(authed)/wizard/WizardListClient-quota-source.test.ts' src/lib/publish/worker.test.ts src/lib/jobs/workers/publish-worker.test.ts src/lib/publish/worker-reconcile-lock-source.test.ts src/lib/publish/shopify-product-webhook.test.ts src/app/api/shopify/callback/webhook-registration-source.test.ts
```

Expected: PASS toàn bộ.

- [ ] **Step 2: Lint các file đã sửa**

Run: `pnpm exec biome check src/lib/publish/shopify-variant-quota*.ts 'src/app/api/wizard/drafts/[id]' 'src/app/(authed)/wizard'`
Expected: không lỗi mới.

- [ ] **Step 3: Build**

Run: `pnpm build`
Expected: build thành công.

- [ ] **Step 4: Đối chiếu với MindCloth thật, chỉ đọc**

Chạy trên VPS một script tsx tạm ở `/tmp`, giống cách đã dùng khi điều tra (chỉ gọi `loadStoreVariantQuotaSnapshot` và `evaluateStoreVariantQuota` với `db: prisma`, không ghi gì). Chạy xong thì xoá script. Với store `cmr8qre95003c8qzshhj5qn3c`:
- `applies` phải là `true` và `totalVariants` khoảng 54.779.
- `needed = 552` cho draft #pvwklb.
- `decision` và `scheduledFor` phải hợp lý với các event tạo product thật trong 24h gần nhất.

Kết quả gửi mày duyệt trước khi deploy.

- [ ] **Step 5: Sau khi deploy (cần mày đồng ý từng bước)**

1. Chạy `pnpm exec tsx scripts/register-shopify-product-webhooks.ts --dry-run` trên VPS, rồi mới chạy thật.
2. Publish một draft nhỏ, rồi đo khoảng cách giữa `created_at` của product trên Shopify và `completed_at` của job SHOPIFY. Kỳ vọng dưới 1 phút nếu webhook chạy, và dưới khoảng 90 giây nếu chỉ dựa vào lịch check.

---

## Ngoài phạm vi (cần mày quyết riêng)

- **Webhook orders.** `registerOrderWebhooks` và route `/api/webhooks/shopify/orders` đã có sẵn nhưng không có chỗ nào gọi đăng ký, nên có thể chưa store nào nhận webhook orders. Plan này chỉ đăng ký `PRODUCTS_CREATE`. Có bật luôn orders không thì mày quyết, vì việc đó thay đổi cách đồng bộ đơn hàng (hiện đang lấy qua Inkhub/Triple Whale?).

- **Nút huỷ hẹn.** Chưa làm. Huỷ phải quyết định trạng thái listing sau huỷ (xoá listing mới tạo hay để `FAILED`), nên tách thành việc riêng.
- **Dọn 26 Hoodie trùng trên Printify** và **sửa lỗi retry sau 502 tạo product trùng.** Hai việc này là bug riêng, sẽ có plan riêng.
- **Dừng sớm 3 listing Hoodie đang chờ Shopify 24h.** Cần thao tác trên dữ liệu prod, chỉ làm khi mày đồng ý.

## Rủi ro đã biết

- Webhook là đường chính nhưng Shopify không đảm bảo luôn tới đúng lúc: có thể trễ, gửi lại, hoặc bị Shopify tắt sau nhiều lần lỗi. `products/create` cũng có thể tới khi product chưa đủ variant/ảnh, nên lần check đó chưa khớp. Vì vậy polling dày ở Task 8 được giữ làm lưới an toàn. Sau khi deploy mà đo thấy webhook ổn định, có thể giãn lịch polling (ví dụ 2 → 3 → 5 → 10 phút) cho nhẹ tải hơn.
- Check dày hơn sẽ tăng số request trong 12 phút đầu: tối đa 7 lần mỗi listing thay vì 2–3 lần, mỗi lần 1 GET Printify cộng 1–2 query Shopify. Với các listing kẹt lâu (tới 24 giờ), số lần check vẫn như cũ vì sau 12 phút lịch quay về mỗi 10 phút.

- Shopify không công bố cách đếm quota chính xác. Hôm 29/09 đã lọt 2.619 variant rồi mới bị chặn. Plan chỉ là **ước tính cho an toàn**, nên vẫn có thể có ngày bị chặn dù app tính là còn quota. Khi đó hành vi giữ như hiện tại: job chờ Shopify rồi báo lỗi.
- Product tạo tay hoặc qua app khác vẫn được tính, vì app đọc từ Shopify. Nhưng chúng có thể xuất hiện sau khi app đã tính xong, cache 60 giây.
- Listing kẹt lâu (như 3 Hoodie hiện tại) được tính là in-flight và chiếm quota cho đến khi attempt kết thúc. Làm vậy để an toàn: nếu Printify đẩy chúng lên sau thì chúng thật sự tốn quota.
