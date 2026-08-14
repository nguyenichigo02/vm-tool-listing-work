export interface InkhubCostBackfillOptions {
  tenantId: string;
  storeId: string | null;
  fromDate: string;
  toDate: string;
  dryRun: boolean;
}

export interface InkhubCostBackfillStore {
  id: string;
  name: string;
  inkhubShopId: number | null;
}

export interface InkhubCostBackfillTarget {
  storeId: string;
  storeName: string;
  shopId: number;
  fromDate: string;
  toDate: string;
}

export interface InkhubCostBackfillJob {
  storeId: string;
  storeName: string;
  shopId: number;
  jobId: string;
}

export interface InkhubCostBackfillResult {
  dryRun: boolean;
  targets: InkhubCostBackfillTarget[];
  jobs: InkhubCostBackfillJob[];
}

export interface InkhubCostBackfillDependencies {
  findStores(input: {
    tenantId: string;
    storeId: string | null;
  }): Promise<InkhubCostBackfillStore[]>;
  enqueue(input: {
    tenantId: string;
    storeId: string;
    shopIds: number[];
    fromDate: string;
    toDate: string;
  }): Promise<{ id?: string | number | null }>;
}

const VALUE_OPTIONS = new Set(["--tenant-id", "--store-id", "--from", "--to"]);
const FLAG_OPTIONS = new Set(["--dry-run", "--enqueue"]);
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function splitArgument(argument: string): { name: string; inlineValue: string | null } {
  const equalsIndex = argument.indexOf("=");
  return {
    name: equalsIndex >= 0 ? argument.slice(0, equalsIndex) : argument,
    inlineValue: equalsIndex >= 0 ? argument.slice(equalsIndex + 1) : null,
  };
}

function readValueOption(
  argv: string[],
  index: number,
  name: string,
  inlineValue: string | null,
  values: Map<string, string>,
): number {
  const value = inlineValue ?? argv[index + 1];
  if (!value || (inlineValue === null && value.startsWith("--"))) {
    throw new Error(`${name} requires a value`);
  }
  if (values.has(name)) throw new Error(`${name} was provided more than once`);
  values.set(name, value);
  return inlineValue === null ? index + 1 : index;
}

function readFlagOption(name: string, inlineValue: string | null, flags: Set<string>): void {
  if (inlineValue !== null) throw new Error(`${name} does not accept a value`);
  if (flags.has(name)) throw new Error(`${name} was provided more than once`);
  flags.add(name);
}

function parseArguments(argv: string[]): { flags: Set<string>; values: Map<string, string> } {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const normalizedArgv = argv.filter((argument) => argument !== "--" && argument.trim().length > 0);

  for (let index = 0; index < normalizedArgv.length; index += 1) {
    const argument = normalizedArgv[index];
    if (!argument?.startsWith("--")) {
      throw new Error(`Unknown argument: ${argument ?? ""}`);
    }

    const { name, inlineValue } = splitArgument(argument);

    if (VALUE_OPTIONS.has(name)) {
      index = readValueOption(normalizedArgv, index, name, inlineValue, values);
      continue;
    }

    if (FLAG_OPTIONS.has(name)) {
      readFlagOption(name, inlineValue, flags);
      continue;
    }

    throw new Error(`Unknown argument: ${name}`);
  }

  return { flags, values };
}

function requiredValue(values: Map<string, string>, name: string): string {
  const value = values.get(name)?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function normalizeDate(value: string, name: "--from" | "--to", endOfDay: boolean): string {
  if (DATE_ONLY_PATTERN.test(value)) {
    const parsed = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
      throw new Error(`${name} must be a valid ISO date or datetime`);
    }
    return parsed.toISOString();
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`${name} must be a valid ISO date or datetime`);
  }
  return parsed.toISOString();
}

export function parseInkhubCostBackfillArgs(argv: string[]): InkhubCostBackfillOptions {
  const { flags, values } = parseArguments(argv);
  const hasDryRun = flags.has("--dry-run");
  const hasEnqueue = flags.has("--enqueue");
  if (hasDryRun === hasEnqueue) {
    throw new Error("exactly one of --dry-run or --enqueue is required");
  }

  const tenantId = requiredValue(values, "--tenant-id");
  const fromDate = normalizeDate(requiredValue(values, "--from"), "--from", false);
  const toDate = normalizeDate(requiredValue(values, "--to"), "--to", true);
  if (fromDate > toDate) throw new Error("--from must be before or equal to --to");

  return {
    tenantId,
    storeId: values.get("--store-id")?.trim() || null,
    fromDate,
    toDate,
    dryRun: hasDryRun,
  };
}

export async function enqueueInkhubCostBackfill(
  options: InkhubCostBackfillOptions,
  dependencies: InkhubCostBackfillDependencies,
): Promise<InkhubCostBackfillResult> {
  const stores = await dependencies.findStores({
    tenantId: options.tenantId,
    storeId: options.storeId,
  });
  const targets = stores.flatMap((store) => {
    if (store.inkhubShopId === null) return [];
    return [
      {
        storeId: store.id,
        storeName: store.name,
        shopId: store.inkhubShopId,
        fromDate: options.fromDate,
        toDate: options.toDate,
      },
    ];
  });

  if (targets.length === 0) {
    throw new Error("No mapped InkHub stores matched the selection");
  }

  if (options.dryRun) {
    return { dryRun: true, targets, jobs: [] };
  }

  const jobs: InkhubCostBackfillJob[] = [];
  for (const target of targets) {
    const job = await dependencies.enqueue({
      tenantId: options.tenantId,
      storeId: target.storeId,
      shopIds: [target.shopId],
      fromDate: target.fromDate,
      toDate: target.toDate,
    });
    jobs.push({
      storeId: target.storeId,
      storeName: target.storeName,
      shopId: target.shopId,
      jobId: String(job.id ?? ""),
    });
  }

  return { dryRun: false, targets, jobs };
}
