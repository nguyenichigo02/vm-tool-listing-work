import { chunkDateRange } from "./backfill";

export interface TripleWhaleRepairOptions {
  tenantId: string;
  to: string;
  allRecords: boolean;
  apply: boolean;
}

export interface TripleWhaleRepairShopPlan {
  credentialId: string;
  customName: string;
  shopDomain: string;
  from: string;
  to: string;
  chunks: number;
}

export interface TripleWhaleRepairDependencies {
  listCredentials(tenantId: string): Promise<
    Array<{
      id: string;
      customName: string;
      shopDomain: string;
      syncFromDate: string;
      earliestStoredDate: string | null;
    }>
  >;
  syncRange(input: { credentialId: string; from: string; to: string }): Promise<void>;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VALUE_OPTIONS = new Set(["--tenant-id", "--to"]);
const FLAG_OPTIONS = new Set(["--all-records", "--apply"]);

function validCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function parseTripleWhaleRepairOptions(args: string[]): TripleWhaleRepairOptions {
  const normalizedArgs = args.filter((argument) => argument !== "--" && argument.trim().length > 0);
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let index = 0; index < normalizedArgs.length; index += 1) {
    const argument = normalizedArgs[index];
    if (!argument?.startsWith("--")) throw new Error(`Unknown argument: ${argument ?? ""}`);

    if (VALUE_OPTIONS.has(argument)) {
      const value = normalizedArgs[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${argument} requires a value`);
      if (values.has(argument)) throw new Error(`${argument} was provided more than once`);
      values.set(argument, value.trim());
      index += 1;
      continue;
    }

    if (FLAG_OPTIONS.has(argument)) {
      if (flags.has(argument)) throw new Error(`${argument} was provided more than once`);
      flags.add(argument);
      continue;
    }

    throw new Error(`Unknown argument: ${argument}`);
  }

  const tenantId = values.get("--tenant-id") ?? "";
  const to = values.get("--to") ?? "";
  const allRecords = flags.has("--all-records");
  if (!tenantId || !to || !allRecords) {
    throw new Error("Missing required --tenant-id, --to, or --all-records");
  }
  if (!validCalendarDate(to)) throw new Error("Dates must use YYYY-MM-DD");

  return {
    tenantId,
    to,
    allRecords,
    apply: flags.has("--apply"),
  };
}

export async function runTripleWhaleRepair(
  options: TripleWhaleRepairOptions,
  dependencies: TripleWhaleRepairDependencies,
): Promise<{
  shops: TripleWhaleRepairShopPlan[];
  totalChunks: number;
  applied: boolean;
}> {
  if (!options.tenantId || !options.to || !options.allRecords) {
    throw new Error("Missing required --tenant-id, --to, or --all-records");
  }
  if (!validCalendarDate(options.to)) throw new Error("Dates must use YYYY-MM-DD");

  const credentials = await dependencies.listCredentials(options.tenantId);
  const planned = credentials.map((credential) => {
    const from =
      credential.earliestStoredDate && credential.earliestStoredDate < credential.syncFromDate
        ? credential.earliestStoredDate
        : credential.syncFromDate;
    if (from > options.to) {
      throw new Error("Credential repair start date must be on or before to");
    }
    const chunks = chunkDateRange({ from, to: options.to }, 31);
    return {
      plan: {
        credentialId: credential.id,
        customName: credential.customName,
        shopDomain: credential.shopDomain,
        from,
        to: options.to,
        chunks: chunks.length,
      },
      chunks,
    };
  });

  if (options.apply) {
    for (const shop of planned) {
      for (const chunk of shop.chunks) {
        await dependencies.syncRange({
          credentialId: shop.plan.credentialId,
          from: chunk.from,
          to: chunk.to,
        });
      }
    }
  }

  return {
    shops: planned.map(({ plan }) => plan),
    totalChunks: planned.reduce((total, shop) => total + shop.chunks.length, 0),
    applied: options.apply,
  };
}
