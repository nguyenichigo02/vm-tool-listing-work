import type {
  ContentGenerator,
  ContentInput,
  ContentOutput,
  ProductOrganizationInput,
  ProductOrganizationOutput,
} from "../types";
import {
  buildListingUserPrompt,
  buildOrganizationUserPrompt,
  ORGANIZATION_JSON_SCHEMA,
  parseListingContentJson,
  parseProductOrganizationJson,
  POD_LISTING_JSON_SCHEMA,
} from "./shared";

export class OpenAiProvider implements ContentGenerator {
  constructor(
    private apiKey: string,
    private modelName: string = "gpt-5-mini",
    private systemPrompt: string = "",
  ) {}

  async generate(input: ContentInput): Promise<ContentOutput> {
    const userParts: Array<Record<string, unknown>> = [];
    if (input.designImageBase64) {
      const mime = input.designImageMimeType || "image/webp";
      userParts.push({
        type: "input_image",
        image_url: `data:${mime};base64,${input.designImageBase64}`,
      });
    }
    userParts.push({ type: "input_text", text: buildListingUserPrompt(input) });

    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.modelName,
        input: [
          {
            role: "system",
            content: [{ type: "input_text", text: this.systemPrompt }],
          },
          {
            role: "user",
            content: userParts,
          },
        ],
        max_output_tokens: 2400,
        text: {
          format: {
            type: "json_schema",
            name: "pod_listing_content",
            strict: true,
            schema: POD_LISTING_JSON_SCHEMA,
          },
        },
      }),
    });

    const data = await response.json().catch(() => null) as any;
    if (!response.ok) {
      throw new OpenAiRequestError(
        response.status,
        data?.error?.message || `OpenAI request failed (${response.status})`,
        data?.error?.code,
        data?.error?.type,
      );
    }

    const resultText = data?.output_text ?? extractOpenAiOutputText(data);
    if (!resultText) throw new Error("OpenAI returned empty response");

    return parseListingContentJson(resultText, {
      tokensIn: data?.usage?.input_tokens ?? 0,
      tokensOut: data?.usage?.output_tokens ?? 0,
    });
  }

  async optimizeProductOrganization(
    input: ProductOrganizationInput,
  ): Promise<ProductOrganizationOutput> {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.modelName,
        input: [
          {
            role: "system",
            content: [{ type: "input_text", text: this.systemPrompt }],
          },
          {
            role: "user",
            content: [{ type: "input_text", text: buildOrganizationUserPrompt(input) }],
          },
        ],
        max_output_tokens: 900,
        text: {
          format: {
            type: "json_schema",
            name: "pod_product_organization",
            strict: true,
            schema: ORGANIZATION_JSON_SCHEMA,
          },
        },
      }),
    });

    const data = await response.json().catch(() => null) as any;
    if (!response.ok) {
      throw new OpenAiRequestError(
        response.status,
        data?.error?.message || `OpenAI request failed (${response.status})`,
        data?.error?.code,
        data?.error?.type,
      );
    }

    const resultText = data?.output_text ?? extractOpenAiOutputText(data);
    if (!resultText) throw new Error("OpenAI returned empty response");

    return parseProductOrganizationJson(resultText, {
      tokensIn: data?.usage?.input_tokens ?? 0,
      tokensOut: data?.usage?.output_tokens ?? 0,
    });
  }
}

export class OpenAiRequestError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
    public type?: string,
  ) {
    super(`OpenAI request failed (${status}): ${message}`);
    this.name = "OpenAiRequestError";
  }
}

function extractOpenAiOutputText(data: any): string {
  const output = Array.isArray(data?.output) ? data.output : [];
  for (const item of output) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const part of content) {
      if (typeof part?.text === "string") return part.text;
    }
  }
  return "";
}
