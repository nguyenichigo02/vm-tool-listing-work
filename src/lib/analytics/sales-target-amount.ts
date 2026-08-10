import { Prisma } from "@prisma/client";

const DECIMAL_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;

export function parseSalesTargetAmount(value: unknown): Prisma.Decimal {
  if (typeof value !== "string" || !DECIMAL_PATTERN.test(value)) {
    throw new Error("Target amount must be a positive decimal with up to 2 decimal places");
  }

  const amount = new Prisma.Decimal(value);
  if (!amount.gt(0)) {
    throw new Error("Target amount must be greater than zero");
  }
  return amount;
}
