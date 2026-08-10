"use client";

import { formatInTimeZone } from "date-fns-tz";
import {
  AlertCircle,
  CalendarClock,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Loader2,
  Pencil,
  RefreshCw,
  Target,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import type {
  SalesTargetPeriodStatus,
  SalesTargetPeriodType,
} from "@/lib/analytics/sales-target-period";
import type { SalesTargetProgressResponse } from "@/lib/analytics/sales-target-progress";

type SalesTargetPanelProps = {
  data: SalesTargetProgressResponse;
  periodType: SalesTargetPeriodType;
  period: string;
  timezone: string;
  onPeriodTypeChange: (value: SalesTargetPeriodType) => void;
  onPeriodChange: (value: string) => void;
  onRetry: () => void;
  onTargetAction: () => void;
};

type SalesTargetCardProps = {
  selectedShopId: string;
  timezone: string;
};

const PERIOD_TYPE_LABELS: Record<SalesTargetPeriodType, string> = {
  MONTH: "Month",
  QUARTER: "Quarter",
};

const MONTH_OPTIONS = [
  { value: "01", label: "Jan", fullLabel: "January" },
  { value: "02", label: "Feb", fullLabel: "February" },
  { value: "03", label: "Mar", fullLabel: "March" },
  { value: "04", label: "Apr", fullLabel: "April" },
  { value: "05", label: "May", fullLabel: "May" },
  { value: "06", label: "Jun", fullLabel: "June" },
  { value: "07", label: "Jul", fullLabel: "July" },
  { value: "08", label: "Aug", fullLabel: "August" },
  { value: "09", label: "Sep", fullLabel: "September" },
  { value: "10", label: "Oct", fullLabel: "October" },
  { value: "11", label: "Nov", fullLabel: "November" },
  { value: "12", label: "Dec", fullLabel: "December" },
] as const;

const QUARTER_OPTIONS = [
  { value: "Q1", label: "Q1", fullLabel: "Quarter 1" },
  { value: "Q2", label: "Q2", fullLabel: "Quarter 2" },
  { value: "Q3", label: "Q3", fullLabel: "Quarter 3" },
  { value: "Q4", label: "Q4", fullLabel: "Quarter 4" },
] as const;

const STATUS_LABELS: Record<SalesTargetPeriodStatus, string> = {
  in_progress: "In progress",
  completed: "Completed",
  upcoming: "Upcoming",
};

const STATUS_ICONS = {
  in_progress: Clock3,
  completed: CheckCircle2,
  upcoming: CalendarClock,
} as const;

export function SalesTargetLoading() {
  return (
    <section
      aria-busy="true"
      aria-label="Loading Shopify sales target"
      className="card sales-target-card"
    >
      <span className="sr-only">Loading Shopify sales target</span>
      <div className="sales-target-skeleton__heading skeleton" />
      <div className="sales-target-skeleton__body">
        <div className="sales-target-skeleton__gauge skeleton" />
        <div className="sales-target-skeleton__metrics">
          <div className="sales-target-skeleton__line skeleton" />
          <div className="sales-target-skeleton__line sales-target-skeleton__line--short skeleton" />
          <div className="sales-target-skeleton__line skeleton" />
        </div>
      </div>
    </section>
  );
}

export function SalesTargetPanel({
  data,
  periodType,
  period,
  timezone,
  onPeriodTypeChange,
  onPeriodChange,
  onRetry,
  onTargetAction,
}: SalesTargetPanelProps) {
  const StatusIcon = STATUS_ICONS[data.period.status];
  const canSetTarget = data.current.amount !== null && !data.current.issue;
  const showConfiguredGauge = Boolean(data.target && data.progress);
  const unavailable = data.current.amount === null;

  return (
    <section aria-label="Shopify sales target" className="card sales-target-card">
      <header className="sales-target-card__header">
        <div className="sales-target-card__title-block">
          <div className="sales-target-card__eyebrow">{data.scope.label}</div>
          <h2>{periodTitle(data.period)} total sales</h2>
          <div className="sales-target-card__status" data-status={data.period.status}>
            <StatusIcon aria-hidden="true" size={14} /> {STATUS_LABELS[data.period.status]}
          </div>
        </div>
        <div className="sales-target-card__controls">
          <fieldset aria-label="Sales target period type" className="sales-target-segmented">
            {(Object.keys(PERIOD_TYPE_LABELS) as SalesTargetPeriodType[]).map((type) => (
              <button
                aria-pressed={periodType === type}
                className={periodType === type ? "is-active" : ""}
                key={type}
                onClick={() => onPeriodTypeChange(type)}
                type="button"
              >
                {PERIOD_TYPE_LABELS[type]}
              </button>
            ))}
          </fieldset>
          <SalesTargetPeriodPicker
            onChange={onPeriodChange}
            period={period}
            periodType={periodType}
            timezone={timezone}
          />
          {data.target || canSetTarget ? (
            <button className="btn btn-sm" onClick={onTargetAction} type="button">
              <Target aria-hidden="true" size={14} /> {data.target ? "Edit target" : "Set target"}
            </button>
          ) : null}
        </div>
      </header>

      {data.current.partial && data.current.totalStores > 0 && data.current.amount !== null && (
        <output aria-live="polite" className="sales-target-partial">
          <span>
            Partial · {data.current.loadedStores}/{data.current.totalStores} stores loaded
          </span>
          <StoreStatusDetails data={data} />
        </output>
      )}

      {unavailable ? (
        <UnavailableSalesState data={data} onRetry={onRetry} />
      ) : showConfiguredGauge ? (
        <ConfiguredSalesState data={data} />
      ) : (
        <MissingTargetState data={data} onTargetAction={onTargetAction} />
      )}
    </section>
  );
}

export function SalesTargetPeriodPicker({
  onChange,
  period,
  periodType,
  timezone,
}: {
  onChange: (value: string) => void;
  period: string;
  periodType: SalesTargetPeriodType;
  timezone: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [viewYear, setViewYear] = useState(() => periodYear(period));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const selectedYear = periodYear(period);
  const currentPeriod = periodKey(periodType, timezone);
  const isMonth = periodType === "MONTH";

  const closePicker = useCallback((returnFocus: boolean) => {
    setIsOpen(false);
    if (returnFocus) {
      window.setTimeout(() => triggerRef.current?.focus(), 0);
    }
  }, []);

  useEffect(() => {
    if (isOpen) setViewYear(selectedYear);
  }, [isOpen, selectedYear]);

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      closePicker(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closePicker(true);
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [closePicker, isOpen]);

  const selectPeriod = (value: string) => {
    onChange(value);
    closePicker(true);
  };

  return (
    <div className="sales-target-period-picker">
      <button
        aria-controls={popoverId}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-label={`Select sales target ${isMonth ? "month" : "quarter"}, currently ${formatPeriodPickerLabel(
          periodType,
          period,
        )}`}
        className="sales-target-period-trigger"
        onClick={() => {
          setViewYear(selectedYear);
          setIsOpen((open) => !open);
        }}
        ref={triggerRef}
        type="button"
      >
        <CalendarDays aria-hidden="true" size={14} />
        <span>{formatPeriodPickerLabel(periodType, period)}</span>
        <ChevronDown
          aria-hidden="true"
          className="sales-target-period-trigger__chevron"
          size={14}
        />
      </button>

      {isOpen && (
        <div
          aria-label={`${isMonth ? "Month" : "Quarter"} picker`}
          className="sales-target-period-popover"
          id={popoverId}
          ref={popoverRef}
          role="dialog"
        >
          <div className="sales-target-period-popover__header">
            <button
              aria-label={`Previous year, ${viewYear - 1}`}
              className="sales-target-period-nav"
              onClick={() => setViewYear((year) => year - 1)}
              type="button"
            >
              <ChevronLeft aria-hidden="true" size={16} />
            </button>
            <strong>{viewYear}</strong>
            <button
              aria-label={`Next year, ${viewYear + 1}`}
              className="sales-target-period-nav"
              onClick={() => setViewYear((year) => year + 1)}
              type="button"
            >
              <ChevronRight aria-hidden="true" size={16} />
            </button>
          </div>

          {isMonth ? (
            <fieldset aria-label={`${viewYear} months`} className="sales-target-period-grid">
              {MONTH_OPTIONS.map((option) => {
                const value = `${viewYear}-${option.value}`;
                const selected = period === value;
                const current = currentPeriod === value;
                return (
                  <button
                    aria-current={current ? "date" : undefined}
                    aria-label={`${option.fullLabel} ${viewYear}`}
                    aria-pressed={selected}
                    className={`sales-target-period-option${selected ? " is-selected" : ""}${
                      current ? " is-current" : ""
                    }`}
                    key={value}
                    onClick={() => selectPeriod(value)}
                    type="button"
                  >
                    <span>{option.label}</span>
                    {current && <span className="sales-target-period-option__dot" />}
                  </button>
                );
              })}
            </fieldset>
          ) : (
            <fieldset
              aria-label={`${viewYear} quarters`}
              className="sales-target-period-grid is-quarter"
            >
              {QUARTER_OPTIONS.map((option) => {
                const value = `${viewYear}-${option.value}`;
                const selected = period === value;
                const current = currentPeriod === value;
                return (
                  <button
                    aria-current={current ? "date" : undefined}
                    aria-label={`${option.fullLabel} ${viewYear}`}
                    aria-pressed={selected}
                    className={`sales-target-period-option${selected ? " is-selected" : ""}${
                      current ? " is-current" : ""
                    }`}
                    key={value}
                    onClick={() => selectPeriod(value)}
                    type="button"
                  >
                    <span>{option.label}</span>
                    {current && <span className="sales-target-period-option__dot" />}
                  </button>
                );
              })}
            </fieldset>
          )}

          <button
            className="sales-target-period-today"
            onClick={() => selectPeriod(currentPeriod)}
            type="button"
          >
            {isMonth ? "This month" : "This quarter"}
          </button>
        </div>
      )}
    </div>
  );
}

function ConfiguredSalesState({ data }: { data: SalesTargetProgressResponse }) {
  const percentage = data.progress?.percentage ?? 0;
  return (
    <div className="sales-target-card__main">
      <div className="sales-target-card__gauge-column">
        <SalesTargetGauge
          percentage={percentage}
          visualPercentage={data.progress?.visualPercentage ?? 0}
        />
        <div className="sales-target-card__gauge-caption">Shopify Total Sales vs target</div>
      </div>
      <SalesTargetMetrics data={data} />
    </div>
  );
}

function MissingTargetState({
  data,
  onTargetAction,
}: {
  data: SalesTargetProgressResponse;
  onTargetAction: () => void;
}) {
  return (
    <div className="sales-target-empty">
      <div className="sales-target-current-block">
        <span className="sales-target-metric-label">Current</span>
        <strong>{formatMoney(data.current.amount, data.current.currencyCode)}</strong>
      </div>
      <div className="sales-target-empty__message">
        <strong>Set a target for {data.period.label} to track progress</strong>
        <span>Shopify Total Sales · {formatPeriodRange(data.period.start, data.period.end)}</span>
      </div>
      <button className="btn btn-primary btn-sm" onClick={onTargetAction} type="button">
        <Target aria-hidden="true" size={15} /> Set target
      </button>
    </div>
  );
}

function UnavailableSalesState({
  data,
  onRetry,
}: {
  data: SalesTargetProgressResponse;
  onRetry: () => void;
}) {
  const statuses = data.current.stores.filter((store) => store.status !== "ok");
  return (
    <div className="sales-target-unavailable" role="alert">
      <div className="sales-target-unavailable__content">
        <AlertCircle aria-hidden="true" size={18} />
        <div>
          <strong>Shopify Total Sales unavailable</strong>
          <span>
            {data.current.issue?.message ?? "Connect Shopify Reports access to load Current."}
          </span>
          {statuses.length > 0 && (
            <ul>
              {statuses.map((store) => (
                <li key={`${store.shopId}:${store.status}`}>
                  {store.storeName}: {store.message ?? store.status.replaceAll("_", " ")}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <button className="btn btn-sm" onClick={onRetry} type="button">
        <RefreshCw aria-hidden="true" size={14} /> Retry
      </button>
    </div>
  );
}

function StoreStatusDetails({ data }: { data: SalesTargetProgressResponse }) {
  const unavailable = data.current.stores.filter((store) => store.status !== "ok");
  if (!unavailable.length) return null;
  return (
    <details className="sales-target-partial__details">
      <summary>View issues</summary>
      <ul>
        {unavailable.map((store) => (
          <li key={`${store.shopId}:${store.status}`}>
            {store.storeName}: {store.message ?? store.status.replaceAll("_", " ")}
          </li>
        ))}
      </ul>
    </details>
  );
}

function SalesTargetMetrics({ data }: { data: SalesTargetProgressResponse }) {
  return (
    <dl className="sales-target-metrics">
      <div>
        <dt>Current</dt>
        <dd>{formatMoney(data.current.amount, data.current.currencyCode)}</dd>
      </div>
      <div>
        <dt>Target</dt>
        <dd>
          {formatMoney(
            data.target?.amount ?? null,
            data.target?.currencyCode ?? data.current.currencyCode,
          )}
        </dd>
      </div>
      <div>
        <dt>Time period</dt>
        <dd>{formatPeriodRange(data.period.start, data.period.end)}</dd>
      </div>
      {data.period.status === "in_progress" && data.period.daysLeft !== null ? (
        <div>
          <dt>Days left</dt>
          <dd>{data.period.daysLeft}</dd>
        </div>
      ) : (
        <div>
          <dt>Status</dt>
          <dd>{STATUS_LABELS[data.period.status]}</dd>
        </div>
      )}
    </dl>
  );
}

export function SalesTargetGauge({
  percentage,
  visualPercentage,
}: {
  percentage: number;
  visualPercentage: number;
}) {
  const pathLength = 270;
  const dashOffset = pathLength - (pathLength * Math.min(100, Math.max(0, visualPercentage))) / 100;
  return (
    <div className="sales-target-gauge">
      <svg
        aria-label={`${formatPercentage(percentage)} of Shopify sales target achieved`}
        className="sales-target-gauge__svg"
        role="img"
        viewBox="0 0 220 130"
      >
        <title>{`${formatPercentage(percentage)} of Shopify sales target achieved`}</title>
        <path
          className="sales-target-gauge__track"
          d="M 24 108 A 86 86 0 0 1 196 108"
          fill="none"
          pathLength={pathLength}
        />
        <path
          className="sales-target-gauge__progress"
          d="M 24 108 A 86 86 0 0 1 196 108"
          fill="none"
          pathLength={pathLength}
          strokeDasharray={pathLength}
          strokeDashoffset={dashOffset}
        />
        <text className="sales-target-gauge__value" textAnchor="middle" x="110" y="90">
          {formatPercentage(percentage)}
        </text>
      </svg>
    </div>
  );
}

export default function SalesTargetCard({ selectedShopId, timezone }: SalesTargetCardProps) {
  const [periodType, setPeriodType] = useState<SalesTargetPeriodType>("MONTH");
  const [period, setPeriod] = useState(() => periodKey("MONTH", timezone));
  const [data, setData] = useState<SalesTargetProgressResponse | null>(null);
  const [dataKey, setDataKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [retryCount, setRetryCount] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [draftAmount, setDraftAmount] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const requestKey = `${selectedShopId}:${periodType}:${period}:${retryCount}`;

  useEffect(() => {
    setPeriod(periodKey("MONTH", timezone));
    setPeriodType("MONTH");
  }, [timezone]);

  useEffect(() => {
    const controller = new AbortController();
    let stopped = false;
    setLoading(true);
    setError(null);
    setData(null);
    setDataKey(null);

    const params = new URLSearchParams({ periodType, period });
    if (selectedShopId) params.set("shopId", selectedShopId);
    fetch(`/api/dashboard/sales-target?${params.toString()}`, { signal: controller.signal })
      .then(async (response) => {
        const body = (await response.json()) as SalesTargetProgressResponse & { error?: string };
        if (!response.ok) throw new Error(body.error ?? "Unable to load Shopify sales target");
        return body;
      })
      .then((body) => {
        if (stopped) return;
        setData(body);
        setDataKey(requestKey);
      })
      .catch((caught: unknown) => {
        if (stopped || (caught instanceof DOMException && caught.name === "AbortError")) return;
        setError(caught instanceof Error ? caught.message : "Unable to load Shopify sales target");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      stopped = true;
      controller.abort();
    };
  }, [period, periodType, requestKey, selectedShopId]);

  const periodChange = useCallback(
    (next: SalesTargetPeriodType) => {
      setPeriodType(next);
      setPeriod(periodKey(next, timezone));
    },
    [timezone],
  );

  const openDialog = useCallback(() => {
    setDraftAmount(data?.target?.amount ?? "");
    setSaveError(null);
    setDialogOpen(true);
  }, [data?.target?.amount]);

  const saveTarget = useCallback(async () => {
    if (!/^\d+(?:\.\d{1,2})?$/.test(draftAmount) || Number(draftAmount) <= 0) {
      setSaveError("Enter a positive amount with up to 2 decimal places.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const response = await fetch("/api/dashboard/sales-target", {
        body: JSON.stringify({
          periodType,
          period,
          shopId: selectedShopId || null,
          targetAmount: draftAmount,
        }),
        headers: { "Content-Type": "application/json" },
        method: "PUT",
      });
      const body = (await response.json()) as SalesTargetProgressResponse & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Unable to save sales target");
      setData(body);
      setDataKey(requestKey);
      setDialogOpen(false);
    } catch (caught: unknown) {
      setSaveError(caught instanceof Error ? caught.message : "Unable to save sales target");
    } finally {
      setSaving(false);
    }
  }, [draftAmount, period, periodType, requestKey, selectedShopId]);

  const currentData = dataKey === requestKey ? data : null;
  return (
    <>
      {loading || !currentData ? (
        error ? (
          <section aria-label="Shopify sales target" className="card sales-target-card">
            <div className="sales-target-error" role="alert">
              <span>{error}</span>
              <button
                className="btn btn-sm"
                onClick={() => setRetryCount((count) => count + 1)}
                type="button"
              >
                <RefreshCw aria-hidden="true" size={14} /> Retry
              </button>
            </div>
          </section>
        ) : (
          <SalesTargetLoading />
        )
      ) : (
        <SalesTargetPanel
          data={currentData}
          onPeriodChange={setPeriod}
          onPeriodTypeChange={periodChange}
          onRetry={() => setRetryCount((count) => count + 1)}
          onTargetAction={openDialog}
          period={period}
          periodType={periodType}
          timezone={timezone}
        />
      )}
      {dialogOpen && (
        <SalesTargetDialog
          amount={draftAmount}
          currencyCode={
            currentData?.target?.currencyCode ?? currentData?.current.currencyCode ?? "USD"
          }
          error={saveError}
          onAmountChange={setDraftAmount}
          onClose={() => {
            if (!saving) setDialogOpen(false);
          }}
          onSave={() => void saveTarget()}
          periodLabel={currentData?.period.label ?? period}
          saving={saving}
        />
      )}
    </>
  );
}

function SalesTargetDialog({
  amount,
  currencyCode,
  error,
  onAmountChange,
  onClose,
  onSave,
  periodLabel,
  saving,
}: {
  amount: string;
  currencyCode: string;
  error: string | null;
  onAmountChange: (value: string) => void;
  onClose: () => void;
  onSave: () => void;
  periodLabel: string;
  saving: boolean;
}) {
  const amountId = useId();
  const titleId = useId();

  return (
    <div className="sales-target-dialog-backdrop">
      <div
        aria-labelledby={titleId}
        aria-modal="true"
        className="sales-target-dialog card"
        role="dialog"
      >
        <div className="sales-target-dialog__header">
          <div>
            <h2 id={titleId}>Set sales target</h2>
            <p>
              {periodLabel} · {currencyCode}
            </p>
          </div>
          <button
            aria-label="Close target dialog"
            className="btn btn-sm"
            disabled={saving}
            onClick={onClose}
            type="button"
          >
            <X aria-hidden="true" size={16} />
          </button>
        </div>
        <label className="sales-target-dialog__label" htmlFor={amountId}>
          Target amount
          <input
            id={amountId}
            inputMode="decimal"
            min="0.01"
            onChange={(event) => onAmountChange(event.target.value)}
            placeholder="240000.00"
            step="0.01"
            type="number"
            value={amount}
          />
        </label>
        {error && (
          <div className="sales-target-dialog__error" role="alert">
            {error}
          </div>
        )}
        <div className="sales-target-dialog__actions">
          <button className="btn btn-sm" disabled={saving} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn-primary btn-sm"
            disabled={saving}
            onClick={onSave}
            type="button"
          >
            {saving ? (
              <Loader2 aria-hidden="true" className="animate-spin" size={14} />
            ) : (
              <Pencil aria-hidden="true" size={14} />
            )}
            {saving ? "Saving…" : "Save target"}
          </button>
        </div>
      </div>
    </div>
  );
}

function periodKey(type: SalesTargetPeriodType, timezone: string): string {
  const month = formatInTimeZone(new Date(), timezone, "yyyy-MM");
  if (type === "MONTH") return month;
  const monthNumber = Number(month.slice(5, 7));
  return `${month.slice(0, 4)}-Q${Math.ceil(monthNumber / 3)}`;
}

function periodYear(period: string): number {
  const year = Number(period.slice(0, 4));
  return Number.isInteger(year) && year > 0 ? year : new Date().getUTCFullYear();
}

function formatPeriodPickerLabel(type: SalesTargetPeriodType, period: string): string {
  const year = periodYear(period);
  if (type === "QUARTER") return `${period.slice(5, 7)} ${year}`;
  const month = MONTH_OPTIONS.find((option) => option.value === period.slice(5, 7));
  return month ? `${month.fullLabel} ${year}` : period;
}

function formatMoney(amount: string | null, currencyCode: string | null): string {
  if (amount === null) return "Unavailable";
  if (!currencyCode) return amount;
  try {
    return new Intl.NumberFormat("en-US", {
      currency: currencyCode,
      maximumFractionDigits: 2,
      style: "currency",
    }).format(Number(amount));
  } catch {
    return `${currencyCode} ${amount}`;
  }
}

function formatPeriodRange(start: string, end: string): string {
  const format = (date: string) =>
    new Intl.DateTimeFormat("en-US", {
      day: "numeric",
      month: "short",
      timeZone: "UTC",
      year: "numeric",
    }).format(new Date(`${date}T00:00:00.000Z`));
  return `${format(start)} – ${format(end)}`;
}

function formatPercentage(value: number): string {
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
}

function periodTitle(period: SalesTargetProgressResponse["period"]): string {
  return period.type === "MONTH" ? period.label.slice(0, 3) : period.label.split(" ")[0];
}
