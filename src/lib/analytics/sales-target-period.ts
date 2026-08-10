export type SalesTargetPeriodType = "MONTH" | "QUARTER";

export type SalesTargetPeriodStatus = "in_progress" | "completed" | "upcoming";

export type SalesTargetPeriod = {
  type: SalesTargetPeriodType;
  key: string;
  label: string;
  start: string;
  end: string;
  status: SalesTargetPeriodStatus;
  daysLeft: number | null;
  effectiveTo: string | null;
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;
const QUARTER_PATTERN = /^(\d{4})-Q([1-4])$/;
const MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const DAY_MS = 86_400_000;

function parseDate(value: string): Date {
  if (!DATE_PATTERN.test(value)) throw new Error(`Invalid date: ${value}`);
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid date: ${value}`);
  }
  return date;
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function monthEnd(year: number, month: number): string {
  return formatDate(new Date(Date.UTC(year, month, 0)));
}

function daysBetween(from: string, to: string): number {
  return Math.round((parseDate(to).getTime() - parseDate(from).getTime()) / DAY_MS);
}

function resolvePeriod(input: { periodType: SalesTargetPeriodType; period: string }): {
  key: string;
  start: string;
  end: string;
  label: string;
} {
  if (input.periodType === "MONTH") {
    const match = MONTH_PATTERN.exec(input.period);
    if (!match) throw new Error("Invalid month period");
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month < 1 || month > 12) throw new Error("Invalid month period");
    const start = `${match[1]}-${match[2]}-01`;
    parseDate(start);
    const end = monthEnd(year, month);
    return { key: input.period, start, end, label: `${MONTH_LABELS[month - 1]} ${year}` };
  }

  const match = QUARTER_PATTERN.exec(input.period);
  if (!match) throw new Error("Invalid quarter period");
  const year = Number(match[1]);
  const quarter = Number(match[2]);
  const startMonth = (quarter - 1) * 3;
  const start = `${match[1]}-${String(startMonth + 1).padStart(2, "0")}-01`;
  parseDate(start);
  const end = monthEnd(year, startMonth + 3);
  return { key: input.period, start, end, label: `Q${quarter} ${year}` };
}

export function normalizeSalesTargetPeriod(input: {
  periodType: SalesTargetPeriodType;
  period: string;
  today: string;
}): SalesTargetPeriod {
  const today = parseDate(input.today);
  const resolved = resolvePeriod(input);
  const start = parseDate(resolved.start);
  const end = parseDate(resolved.end);

  let status: SalesTargetPeriodStatus;
  let daysLeft: number | null;
  let effectiveTo: string | null;
  if (today < start) {
    status = "upcoming";
    daysLeft = null;
    effectiveTo = null;
  } else if (today > end) {
    status = "completed";
    daysLeft = 0;
    effectiveTo = resolved.end;
  } else {
    status = "in_progress";
    daysLeft = daysBetween(input.today, resolved.end);
    effectiveTo = input.today;
  }

  return {
    type: input.periodType,
    key: resolved.key,
    label: resolved.label,
    start: resolved.start,
    end: resolved.end,
    status,
    daysLeft,
    effectiveTo,
  };
}
