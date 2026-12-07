export interface ContentInput {
  designName: string;
  productType: string;
  colors: string[];
  placement: string;
  /** Optional base64-encoded design image so multimodal models (Claude, Gemini, OpenAI) can inspect the artwork visually. */
  designImageBase64?: string;
  designImageMimeType?: string;
  /** When true (e.g. Auto Queue), skip generating tags/altText to save output tokens and latency. */
  descriptionOnly?: boolean;
}

export interface ContentOutput {
  title: string;
  description: string;
  tags: string[];
  altText: string;
  tokensIn: number;
  tokensOut: number;
}

export interface ContentGenerator {
  generate(input: ContentInput): Promise<ContentOutput>;
}

export interface ProductOrganizationInput {
  title: string;
  descriptionHtml: string;
  productType: string;
  canonicalProductType?: string | null;
  currentTags: string[];
  currentCollections: string[];
  selectedColors: string[];
  designContext?: string | null;
  niche?: string | null;
}

export interface ProductOrganizationOutput {
  tags: string[];
  collections: string[];
  tokensIn: number;
  tokensOut: number;
}

export interface ProductOrganizationOptimizer {
  optimizeProductOrganization(input: ProductOrganizationInput): Promise<ProductOrganizationOutput>;
}
