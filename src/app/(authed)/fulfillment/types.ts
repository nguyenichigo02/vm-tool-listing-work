export interface AppStoreSummaryDto {
  id: string;
  name: string;
  shopifyDomain: string;
}

export interface FfmFactoryDto {
  id: string;
  code: string;
  label: string;
  sheetLabel: string;
  aliases: string[];
  colorHex: string;
  isActive: boolean;
  sortOrder: number;
}

export interface FfmStoreConfigDto {
  id: string;
  code: string;
  label: string;
  storeId: string | null;
  shopifyDomain: string | null;
  shopifyClientId: string | null;
  hasClientSecret: boolean;
  hasStaticToken: boolean;
  ffmTabPrefix: string;
  ckfTabName: string | null;
  customTabName: string | null;
  merchizeBatchTab: string | null;
  merchizeWholeTab: string | null;
  orderHash: boolean;
  trackingStartDate: string | null;
  trackingStartAfterOrder: string | null;
  inkhubAliases: string[];
  isActive: boolean;
}

export interface FfmMerchizeSkuDto {
  id: string;
  storeCode: string;
  productKind: "Ornament" | "Suncatcher";
  personalizedMode: "YES" | "NO" | "BOTH";
  sizeKey: string;
  merchizeSku: string;
  merchizeType: string;
}

export interface FfmOrderItemDto {
  id: string;
  orderId: string;
  lineIndex: number;
  factoryId: string | null;
  factoryCode: string | null;
  status: string;
  issueTag: string | null;
  itemTitle: string;
  parsedTitle: string;
  color: string | null;
  size: string | null;
  sku: string | null;
  quantity: number;
  imageUrl: string | null;
  personalizeText: string | null;
  productType: string | null;
  frontDesignUrl: string | null;
  mockupFrontUrl: string | null;
  factoryNote: string | null;
  trackingNumber: string | null;
  baseCost: number | null;
  shippingCost: number | null;
  totalCost: number | null;
  costSource: string | null;
  splitFromItemId: string | null;
  mergedFromOrderId?: string | null;
  mergedFromOrderCode?: string | null;
  version: number;
  factory: { id: string; code: string; label: string; colorHex: string } | null;
  order: {
    id: string;
    storeCode: string;
    orderCode: string;
    manualOrderCode: string | null;
    originalOrderCode: string | null;
    orderKind: string;
    orderMonth: string;
    orderDate: string;
    customerName: string;
    countryCode: string;
    stateCode: string | null;
    city: string;
    zip: string;
    csNote: string | null;
    shopifyTotalQty: number | null;
    expectedQty: number;
    doneQty: number;
    orderTotalCost: number;
    siblingCount: number;
  };
}
