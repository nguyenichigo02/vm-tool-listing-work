import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import {
  executeShopifyOnlyMockupSwap,
  invalidateShopifySwapProductsCache,
} from "@/lib/shopify/mockup-swap";

const ExecuteMockupSwapSchema = z.object({
  storeId: z.string().min(1),
  shopifyProductId: z.string().min(1),
  templateId: z.string().min(1),
  lightDesignId: z.string().min(1).nullable().optional(),
  darkDesignId: z.string().min(1).nullable().optional(),
  primaryColorName: z.string().min(1).nullable().optional(),
});

export async function POST(request: NextRequest) {
  const { session, response } = await requireFeature("mockup_library");
  if (response) return response;

  const parsed = ExecuteMockupSwapSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu thay mockup không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const data = parsed.data;
  if (!data.lightDesignId && !data.darkDesignId) {
    return NextResponse.json(
      { error: "Vui lòng chọn hoặc upload ít nhất 1 file design PNG trước khi thay mockup" },
      { status: 400 },
    );
  }

  try {
    const result = await executeShopifyOnlyMockupSwap({
      tenantId: session.tenantId,
      storeId: data.storeId,
      shopifyProductId: data.shopifyProductId,
      templateId: data.templateId,
      lightDesignId: data.lightDesignId ?? null,
      darkDesignId: data.darkDesignId ?? null,
      primaryColorName: data.primaryColorName ?? null,
    });

    invalidateShopifySwapProductsCache(data.storeId);

    const { ipAddress, userAgent } = getRequestInfo(request);
    await logAudit({
      tenantId: session.tenantId,
      actorUserId: session.id,
      action: "shopify_mockup.swap",
      resourceType: "ShopifyProduct",
      resourceId: result.shopifyProductId,
      metadata: {
        storeId: data.storeId,
        templateId: data.templateId,
        templateName: result.templateName,
        replacedColors: result.replacedColors,
        skippedColors: result.skippedColors,
        uploadedMediaCount: result.uploadedMediaCount,
        attachedVariantCount: result.attachedVariantCount,
        deletedOldMediaCount: result.deletedOldMediaCount,
        skuPreservedCount: result.skuPreservedCount,
      },
      ipAddress,
      userAgent,
    });

    return NextResponse.json({ ok: true, result });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Thay mockup trên Shopify thất bại" },
      { status: 400 },
    );
  }
}
