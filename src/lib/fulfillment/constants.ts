import type { FfmIssueTag, FfmItemStatus, FfmOrderKind, FfmTrackingState } from "@prisma/client";

export interface DefaultFactorySeed {
  code: string;
  label: string;
  sheetLabel: string;
  aliases: string[];
  colorHex: string;
  sortOrder: number;
}

export const DEFAULT_FFM_FACTORIES: DefaultFactorySeed[] = [
  {
    code: "BEEFUL",
    label: "Beeful",
    sheetLabel: "FF Beeful",
    aliases: ["beeful", "beeful us", "ff beeful", "bf"],
    colorHex: "#2563eb",
    sortOrder: 1,
  },
  {
    code: "MERCHIZE",
    label: "Merchize",
    sheetLabel: "FF Merchize",
    aliases: ["merchize", "mechanize", "ff merchize", "ff mechanize"],
    colorHex: "#7c3aed",
    sortOrder: 2,
  },
  {
    code: "PRINTIFY",
    label: "Printify",
    sheetLabel: "FF Printify",
    aliases: ["printify", "ff printify"],
    colorHex: "#16a34a",
    sortOrder: 3,
  },
  {
    code: "CKF",
    label: "CKF",
    sheetLabel: "FF CKF",
    aliases: ["ckf", "ff ckf", "cat kiss fish", "panda"],
    colorHex: "#ea580c",
    sortOrder: 4,
  },
  {
    code: "DREAMSHIP",
    label: "Dreamship",
    sheetLabel: "FF Dreamship",
    aliases: ["dreamship", "ff dreamship"],
    colorHex: "#0891b2",
    sortOrder: 5,
  },
  {
    code: "CJDROPSHIPPING",
    label: "CJDropshipping",
    sheetLabel: "FF CJDropshipping",
    aliases: ["cj", "cjdropshipping", "cj dropshipping", "ff cjdropshipping"],
    colorHex: "#ca8a04",
    sortOrder: 6,
  },
];

export interface DefaultStoreSeed {
  code: string;
  label: string;
  shopifyDomain: string | null;
  ffmTabPrefix: string;
  ckfTabName: string | null;
  customTabName: string | null;
  merchizeBatchTab: string | null;
  merchizeWholeTab: string | null;
  orderHash: boolean;
  oneSizeConfigJson: { sizes: string[]; label: string; sku: string } | null;
  trackingStartDate: string | null;
  trackingStartAfterOrder: string | null;
  inkhubAliases: string[];
}

export const DEFAULT_FFM_STORES: DefaultStoreSeed[] = [
  {
    code: "TM",
    label: "ThreadsMuse",
    shopifyDomain: "xrf1u2-0u.myshopify.com",
    ffmTabPrefix: "ThreadsMuse",
    ckfTabName: "1A. TM - Order information",
    customTabName: "TM",
    merchizeBatchTab: "TM",
    merchizeWholeTab: "TM - Whole Order",
    orderHash: false,
    oneSizeConfigJson: null,
    trackingStartDate: "2026-10-05",
    trackingStartAfterOrder: "TM34398",
    inkhubAliases: ["threadsmuse", "tm"],
  },
  {
    code: "YM",
    label: "Yarnmerch",
    shopifyDomain: "bdfeb5-b0.myshopify.com",
    ffmTabPrefix: "Yarnmerch",
    ckfTabName: "1B. YM - Order information",
    customTabName: null,
    merchizeBatchTab: null,
    merchizeWholeTab: null,
    orderHash: false,
    oneSizeConfigJson: null,
    trackingStartDate: "2026-10-05",
    trackingStartAfterOrder: "",
    inkhubAliases: ["yarnmerch", "yarnvogue", "ym"],
  },
  {
    code: "TLL",
    label: "TheLuckyLounge",
    shopifyDomain: "ct63im-py.myshopify.com",
    ffmTabPrefix: "TheLuckyLounge",
    ckfTabName: "1C. TLL - Order information",
    customTabName: "TLL",
    merchizeBatchTab: "TLL",
    merchizeWholeTab: "TLL Whole Order",
    orderHash: true,
    oneSizeConfigJson: null,
    trackingStartDate: "2026-10-05",
    trackingStartAfterOrder: "",
    inkhubAliases: ["theluckylounge", "the lucky lounge", "tll"],
  },
  {
    code: "MC",
    label: "MindCloth",
    shopifyDomain: null,
    ffmTabPrefix: "MindCloth",
    ckfTabName: null,
    customTabName: "MC",
    merchizeBatchTab: "MC",
    merchizeWholeTab: "MC - Whole Order",
    orderHash: false,
    oneSizeConfigJson: null,
    trackingStartDate: null,
    trackingStartAfterOrder: null,
    inkhubAliases: ["mindcloth", "mc"],
  },
  {
    code: "NLL",
    label: "NineLivesLeft",
    shopifyDomain: null,
    ffmTabPrefix: "NineLivesLeft",
    ckfTabName: null,
    customTabName: null,
    merchizeBatchTab: null,
    merchizeWholeTab: null,
    orderHash: false,
    oneSizeConfigJson: null,
    trackingStartDate: null,
    trackingStartAfterOrder: null,
    inkhubAliases: ["ninelivesleft", "nll"],
  },
  {
    code: "GT",
    label: "GardenisTee",
    shopifyDomain: null,
    ffmTabPrefix: "GardenisTee",
    ckfTabName: null,
    customTabName: null,
    merchizeBatchTab: null,
    merchizeWholeTab: null,
    orderHash: false,
    oneSizeConfigJson: null,
    trackingStartDate: null,
    trackingStartAfterOrder: null,
    inkhubAliases: ["gardenistee", "gt"],
  },
  {
    code: "BT",
    label: "BirderyTees",
    shopifyDomain: null,
    ffmTabPrefix: "BirderyTees",
    ckfTabName: null,
    customTabName: "BT",
    merchizeBatchTab: "BT",
    merchizeWholeTab: "BT Whole Order",
    orderHash: true,
    oneSizeConfigJson: {
      sizes: ["3.5x3.5"],
      label: "One size",
      sku: "ACORVNCS2000CA01",
    },
    trackingStartDate: null,
    trackingStartAfterOrder: null,
    inkhubAliases: ["birderytees", "bt"],
  },
];

export interface DefaultMerchizeSkuSeed {
  storeCode: string;
  productKind: "Ornament" | "Suncatcher";
  personalizedMode: "YES" | "NO" | "BOTH";
  sizeKey: string;
  merchizeSku: string;
  merchizeType: string;
}

const ORN_TYPE = "Printed & Cut-out Acrylic Ornaments";
const SUN_TYPE = "Custom Shape Water Ripple Acrylic Suncatcher";

export const DEFAULT_MERCHIZE_SKU_RULES: DefaultMerchizeSkuSeed[] = [
  // TM Ornament Personalized
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "YES",
    sizeKey: "4x4",
    merchizeSku: "ACORVNCS2000DA59",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "YES",
    sizeKey: "4.5x4.5",
    merchizeSku: "ACORVNCS2000DA60",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "YES",
    sizeKey: "5x5",
    merchizeSku: "ACORVNCS2000DA76",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "YES",
    sizeKey: "5.5x5.5",
    merchizeSku: "ACORVNCS2000DA37",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "YES",
    sizeKey: "6x6",
    merchizeSku: "ACORVNCS2000DA56",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "YES",
    sizeKey: "7x7",
    merchizeSku: "ACORVNCS2000DB71",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "YES",
    sizeKey: "8x8",
    merchizeSku: "ACORVNCS2000DA47",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "YES",
    sizeKey: "9x9",
    merchizeSku: "ACORVNCS2000DA57",
    merchizeType: ORN_TYPE,
  },
  // TM Ornament Non-Personalized
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "NO",
    sizeKey: "4x4",
    merchizeSku: "ACORVNCC1000DA59",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "NO",
    sizeKey: "4.5x4.5",
    merchizeSku: "ACORVNCC1000DA60",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "NO",
    sizeKey: "5x5",
    merchizeSku: "ACORVNCC1000DA76",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "NO",
    sizeKey: "5.5x5.5",
    merchizeSku: "ACORVNCC1000DA37",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "NO",
    sizeKey: "6x6",
    merchizeSku: "ACORVNCC1000DA56",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "NO",
    sizeKey: "7x7",
    merchizeSku: "ACORVNCC1000DB71",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "NO",
    sizeKey: "8x8",
    merchizeSku: "ACORVNCC1000DA47",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Ornament",
    personalizedMode: "NO",
    sizeKey: "9x9",
    merchizeSku: "ACORVNCC1000DA57",
    merchizeType: ORN_TYPE,
  },
  // TM Suncatcher
  {
    storeCode: "TM",
    productKind: "Suncatcher",
    personalizedMode: "BOTH",
    sizeKey: "2.5x2.5",
    merchizeSku: "CWRAVN000000EB42",
    merchizeType: SUN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Suncatcher",
    personalizedMode: "BOTH",
    sizeKey: "3.5x3.5",
    merchizeSku: "CWRAVN000000EA46",
    merchizeType: SUN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Suncatcher",
    personalizedMode: "BOTH",
    sizeKey: "4x4",
    merchizeSku: "CWRAVN000000EA44",
    merchizeType: SUN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Suncatcher",
    personalizedMode: "BOTH",
    sizeKey: "5x5",
    merchizeSku: "CWRAVN000000EA45",
    merchizeType: SUN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Suncatcher",
    personalizedMode: "BOTH",
    sizeKey: "6x6",
    merchizeSku: "CWRAVN000000EA47",
    merchizeType: SUN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Suncatcher",
    personalizedMode: "BOTH",
    sizeKey: "8x8",
    merchizeSku: "CWRAVN000000EA00",
    merchizeType: SUN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Suncatcher",
    personalizedMode: "BOTH",
    sizeKey: "10x10",
    merchizeSku: "CWRAVN000000EA01",
    merchizeType: SUN_TYPE,
  },
  {
    storeCode: "TM",
    productKind: "Suncatcher",
    personalizedMode: "BOTH",
    sizeKey: "12x12",
    merchizeSku: "CWRAVN000000EA02",
    merchizeType: SUN_TYPE,
  },
  // MC Ornament
  {
    storeCode: "MC",
    productKind: "Ornament",
    personalizedMode: "BOTH",
    sizeKey: "4x4",
    merchizeSku: "ACORVNCS2000DA59",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "MC",
    productKind: "Ornament",
    personalizedMode: "BOTH",
    sizeKey: "4.5x4.5",
    merchizeSku: "ACORVNCS2000DA60",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "MC",
    productKind: "Ornament",
    personalizedMode: "BOTH",
    sizeKey: "5x5",
    merchizeSku: "ACORVNCS2000DA76",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "MC",
    productKind: "Ornament",
    personalizedMode: "BOTH",
    sizeKey: "5.5x5.5",
    merchizeSku: "ACORVNCS2000DA37",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "MC",
    productKind: "Ornament",
    personalizedMode: "BOTH",
    sizeKey: "6x6",
    merchizeSku: "ACORVNCS2000DA56",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "MC",
    productKind: "Ornament",
    personalizedMode: "BOTH",
    sizeKey: "7x7",
    merchizeSku: "ACORVNCS2000DB71",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "MC",
    productKind: "Ornament",
    personalizedMode: "BOTH",
    sizeKey: "8x8",
    merchizeSku: "ACORVNCS2000DA47",
    merchizeType: ORN_TYPE,
  },
  {
    storeCode: "MC",
    productKind: "Ornament",
    personalizedMode: "BOTH",
    sizeKey: "9x9",
    merchizeSku: "ACORVNCS2000DA57",
    merchizeType: ORN_TYPE,
  },
];

export const FFM_ITEM_STATUS_LABELS: Record<FfmItemStatus, string> = {
  NEW: "Mới (Chưa phân xưởng)",
  ROUTED: "Đã chọn xưởng",
  PENDING: "Tạm giữ / Chờ",
  FF_DONE: "FF Done",
  TRACKING_UPDATED: "Tracking Updated",
  HAS_ISSUE: "Có lỗi (Issue)",
  CANCELLED: "Đã hủy",
};

export const FFM_ISSUE_TAG_LABELS: Record<FfmIssueTag, string> = {
  OUT_OF_STOCK: "Hết hàng (Out stock)",
  MISSING_DESIGN: "Thiếu link Design",
  WRONG_ADDRESS: "Sai địa chỉ",
  UNMATCHED_SKU: "Không khớp SKU/Item",
  CUSTOMER_HOLD: "Khách yêu cầu giữ/đổi",
  RESHIP_CONFIRM: "Chờ xác nhận Reship",
  MISSING_ITEM_SYNC: "Thiếu item so với Shopify / Printify",
  MISSING_COST: "Thiếu tiền Cost",
  OTHER: "Khác",
};

export const FFM_ORDER_KIND_LABELS: Record<FfmOrderKind, string> = {
  NORMAL: "Đơn thường",
  RESHIP: "Reship",
  MANUAL: "Đơn manual",
  SAMPLE: "Mẫu (Sample)",
};

export const FFM_TRACKING_STATE_LABELS: Record<FfmTrackingState, string> = {
  WAITING: "Waiting",
  READY: "Ready",
  REVIEW: "Review",
  DONE: "Done",
  SKIPPED: "Skipped",
};

export const MERCHIZE_HEADERS = [
  "mockUpFront",
  "mockUpBack",
  "designFront",
  "designBack",
  "designSleeve",
  "designHood",
  "type",
  "title",
  "sku",
  "merchizeSku",
  "PrintingMethod",
  "size",
  "color",
  "orderNumber",
  "quantity",
  "tag",
  "name",
  "address1",
  "address2",
  "city",
  "state",
  "country",
  "phone",
  "email",
  "postalCode",
  "tax",
  "thankcard",
  "brandkitA5clothes",
  "brandkitA5",
  "brandkitA6",
] as const;
