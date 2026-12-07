import { mergeOptimizedTags, normalizeOrganizationCollections } from "@/lib/wizard/product-organization";
import type {
  ContentInput,
  ContentOutput,
  ProductOrganizationInput,
  ProductOrganizationOutput,
} from "../types";

export const POD_LISTING_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: {
      type: "string",
      description: "Product title, max 60 characters.",
    },
    description: {
      type: "string",
      description: "Rich 6-part HTML product description (~280-400 words) matching the exact sample format.",
    },
    tags: {
      type: "array",
      description: "Exactly 15 distinct SEO tags.",
      items: { type: "string" },
    },
    altText: {
      type: "string",
      description: "Alt text for the primary product image, max 125 characters.",
    },
  },
  required: ["title", "description", "tags", "altText"],
} as const;

export const ORGANIZATION_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    tags: {
      type: "array",
      items: { type: "string" },
      description: "Max 15 short searchable Shopify tags.",
    },
    collections: {
      type: "array",
      items: { type: "string" },
      description: "Broad Shopify Manual Collection title or handle suggestions.",
    },
  },
  required: ["tags", "collections"],
} as const;

export function buildListingUserPrompt(input: ContentInput): string {
  const schemaInstruction = input.descriptionOnly
    ? `Follow the EXACT 6-part HTML description structure and gold-standard sample format in the system prompt.
Return ONLY valid JSON: {"title": "", "description": "<full 6-part HTML>", "tags": [], "altText": ""}.
Do NOT spend tokens generating tags, title, or altText — focus 100% on writing the rich 6-part HTML description.`
    : `Follow the EXACT 6-part HTML description structure and gold-standard sample format in the system prompt.
Return ONLY valid JSON matching the required schema (title, description, tags, altText).`;

  return `Please generate high-converting Shopify POD listing content for the following product.
${input.designImageBase64 ? "An image of the actual design artwork is attached — inspect every visual detail, text, colors, and style carefully and describe it accurately.\n" : ""}Design Name: ${input.designName}
Product Type: ${input.productType}
Placement: ${input.placement}
Colors: ${input.colors.join(", ")}

${schemaInstruction}`;
}

export function buildOrganizationUserPrompt(input: ProductOrganizationInput): string {
  return `Generate Shopify SEO tags and manual collection suggestions for this product.
Return strict JSON:
{
  "tags": string[],
  "collections": string[]
}

Rules:
- Max 15 tags.
- Tags must be short searchable Shopify tags.
- Collections should be broad store collection names, not too specific.
- Do not include duplicates.
- Do not include internal tags like mockupai or draft-preview.
- Prefer existing product type, audience, material, print method, niche, occasion.
- Prefer broad collection names such as T-Shirts, Hoodies, Sweatshirts, Patriotic, Gifts, New Arrivals, Men's Clothing, Women's Clothing.

Product:
Title: ${input.title}
Product Type: ${input.productType}
Canonical Product Type: ${input.canonicalProductType ?? ""}
Colors: ${input.selectedColors.join(", ")}
Current Tags: ${input.currentTags.join(", ")}
Current Collections: ${input.currentCollections.join(", ")}
Design Context: ${input.designContext ?? ""}
Niche: ${input.niche ?? ""}
Description HTML:
${input.descriptionHtml}`;
}

export function parseListingContentJson(
  resultText: string,
  usage: { tokensIn: number; tokensOut: number },
): ContentOutput {
  const parsed = JSON.parse(extractJsonObject(resultText));
  const tags: string[] = Array.isArray(parsed.tags)
    ? parsed.tags.map((tag: unknown) => String(tag).trim()).filter(Boolean).slice(0, 15)
    : [];

  return {
    title: String(parsed.title ?? ""),
    description: String(parsed.description ?? ""),
    tags,
    altText: String(parsed.altText ?? ""),
    tokensIn: usage.tokensIn,
    tokensOut: usage.tokensOut,
  };
}

export function parseProductOrganizationJson(
  resultText: string,
  usage: { tokensIn: number; tokensOut: number },
): ProductOrganizationOutput {
  const parsed = JSON.parse(extractJsonObject(resultText));
  return {
    tags: mergeOptimizedTags(Array.isArray(parsed.tags) ? parsed.tags : [], []),
    collections: normalizeOrganizationCollections(
      Array.isArray(parsed.collections) ? parsed.collections : [],
    ),
    tokensIn: usage.tokensIn,
    tokensOut: usage.tokensOut,
  };
}

export function extractJsonObject(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);

  return trimmed;
}
