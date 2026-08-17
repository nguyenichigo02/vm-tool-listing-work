import { formatInTimeZone, fromZonedTime } from "date-fns-tz";

export const MAILBOX_RESPONSE_TIME_ZONE = "Asia/Ho_Chi_Minh" as const;

function assertValidDate(value: Date, name: string): void {
  if (Number.isNaN(value.getTime())) {
    throw new Error(`invalid_${name}`);
  }
}

function isAfterFridayCutoff(messageAt: Date): boolean {
  return formatInTimeZone(messageAt, MAILBOX_RESPONSE_TIME_ZONE, "HH:mm:ss.SSS") > "18:00:00.000";
}

export function isResponseStartDeferred(messageAt: Date): boolean {
  assertValidDate(messageAt, "message_at");
  const weekday = Number(formatInTimeZone(messageAt, MAILBOX_RESPONSE_TIME_ZONE, "i"));
  return weekday >= 6 || (weekday === 5 && isAfterFridayCutoff(messageAt));
}

export function effectiveResponseStartAt(messageAt: Date): Date {
  assertValidDate(messageAt, "message_at");
  if (!isResponseStartDeferred(messageAt)) return new Date(messageAt.getTime());

  const weekday = Number(formatInTimeZone(messageAt, MAILBOX_RESPONSE_TIME_ZONE, "i"));
  const daysUntilMonday = 8 - weekday;
  const localDate = new Date(
    `${formatInTimeZone(messageAt, MAILBOX_RESPONSE_TIME_ZONE, "yyyy-MM-dd")}T00:00:00.000Z`,
  );
  localDate.setUTCDate(localDate.getUTCDate() + daysUntilMonday);
  const mondayDate = localDate.toISOString().slice(0, 10);
  return fromZonedTime(`${mondayDate}T08:00:00.000`, MAILBOX_RESPONSE_TIME_ZONE);
}

export function elapsedResponseMs(startAt: Date, endAt: Date): bigint {
  assertValidDate(startAt, "response_start");
  assertValidDate(endAt, "response_end");
  return BigInt(Math.max(0, endAt.getTime() - startAt.getTime()));
}
