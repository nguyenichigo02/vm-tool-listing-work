"use client";

import {
  AlertTriangle,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Plus,
  Search,
  Square,
} from "lucide-react";
import { useId, useMemo, useState } from "react";
import type { WizardAvailableColor } from "@/lib/wizard/available-colors";

type StoreColor = {
  id: string;
  name: string;
  hex: string;
};

type Props = {
  colors: StoreColor[];
  selectedIds: Set<string>;
  onToggle: (colorId: string) => void;
  onSelectAll: () => void;
  onDeselectAll: () => void;
  /** colorId → true if custom mockup available */
  customAvailabilityByColorId?: Map<string, boolean>;
  isCustomTemplate?: boolean;
  availableColors?: WizardAvailableColor[];
  onAddColor?: (color: WizardAvailableColor) => void | Promise<void>;
  addingColorKey?: string | null;
  catalogError?: string | null;
  onRetryCatalog?: () => void;
};

export function ColorPicker({
  colors,
  selectedIds,
  onToggle,
  onSelectAll,
  onDeselectAll,
  customAvailabilityByColorId,
  isCustomTemplate,
  availableColors = [],
  onAddColor,
  addingColorKey,
  catalogError,
  onRetryCatalog,
}: Props) {
  const [showCatalogColors, setShowCatalogColors] = useState(false);
  const [search, setSearch] = useState("");
  const catalogListId = useId();
  const addableColors = useMemo(() => {
    const query = search.trim().toLowerCase();
    return availableColors.filter((color) => {
      if (color.isTemplateColor || (color.storeColorId && color.isSelected)) return false;
      return !query || color.name.toLowerCase().includes(query);
    });
  }, [availableColors, search]);

  return (
    <div className="card" style={{ padding: 16 }}>
      <div className="flex items-center justify-between" style={{ marginBottom: 16 }}>
        <h3 style={{ fontWeight: 600, fontSize: "0.95rem", margin: 0 }}>Màu sắc</h3>
        <span style={{ fontSize: "0.75rem", color: "var(--text-secondary)" }}>
          Đã chọn {selectedIds.size}/{colors.length}
        </span>
      </div>

      <div className="flex gap-2 mb-4">
        <button
          type="button"
          className="btn btn-secondary"
          style={{ padding: "4px 8px", fontSize: "0.75rem", flex: 1 }}
          onClick={onSelectAll}
        >
          Chọn hết
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          style={{ padding: "4px 8px", fontSize: "0.75rem", flex: 1 }}
          onClick={onDeselectAll}
        >
          Bỏ chọn
        </button>
      </div>

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          maxHeight: 400,
          overflowY: "auto",
        }}
      >
        {colors.map((color) => {
          const selected = selectedIds.has(color.id);
          const missingCustomMockup =
            isCustomTemplate && customAvailabilityByColorId
              ? !customAvailabilityByColorId.get(color.id)
              : false;
          return (
            <button
              aria-pressed={selected}
              aria-label={`${color.name}${missingCustomMockup ? ", thiếu mockup custom" : ""}`}
              className="wizard-color-picker__row"
              type="button"
              key={color.id}
              onClick={() => onToggle(color.id)}
              title={
                missingCustomMockup
                  ? "Màu này chưa có mockup custom — có thể upload ở khối mockup bên dưới."
                  : color.name
              }
              style={{
                display: "flex",
                width: "100%",
                alignItems: "center",
                gap: 12,
                padding: "8px 12px",
                borderRadius: "var(--radius-md)",
                cursor: "pointer",
                textAlign: "left",
                font: "inherit",
              }}
            >
              {selected ? (
                <CheckSquare
                  size={18}
                  className="wizard-color-picker__selected-icon"
                  strokeWidth={2.5}
                  aria-hidden="true"
                />
              ) : (
                <Square size={18} color="var(--text-muted)" aria-hidden="true" />
              )}
              <div
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: "50%",
                  backgroundColor: color.hex,
                  border: "1px solid var(--border-hover)",
                }}
              />
              {missingCustomMockup && (
                <div
                  style={{
                    minWidth: 0,
                    flex: 1,
                    display: "grid",
                    gap: 2,
                  }}
                >
                  <span style={{ fontSize: "0.85rem", fontWeight: 600, overflowWrap: "anywhere" }}>
                    {color.name}
                  </span>
                  <span
                    style={{
                      fontSize: "0.68rem",
                      fontWeight: 800,
                      color: "#92400e",
                      lineHeight: 1.25,
                    }}
                  >
                    Thiếu mockup · upload bên dưới
                  </span>
                </div>
              )}
              {!missingCustomMockup && (
                <span style={{ fontSize: "0.85rem", fontWeight: 600, flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
                  {color.name}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {onAddColor && (
        <div
          style={{ marginTop: 12, borderTop: "1px solid var(--border-default)", paddingTop: 12 }}
        >
          <button
            type="button"
            className="btn btn-secondary wizard-color-picker__catalog-trigger"
            aria-expanded={showCatalogColors}
            aria-controls={catalogListId}
            style={{
              width: "100%",
              justifyContent: "space-between",
              gap: 8,
              minHeight: 40,
              padding: "8px 12px",
              fontSize: "0.82rem",
              whiteSpace: "nowrap",
            }}
            onClick={() => setShowCatalogColors((current) => !current)}
          >
            <Plus size={15} />
            <span style={{ flex: 1, textAlign: "left" }}>
              {showCatalogColors ? "Ẩn catalog" : "Thêm màu catalog"}
            </span>
            {showCatalogColors ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>

          {!showCatalogColors && (
            <p
              style={{
                margin: "6px 2px 0",
                color: "var(--text-secondary)",
                fontSize: "0.68rem",
                lineHeight: 1.35,
              }}
            >
              Thêm màu ngoài template chỉ cho listing này nếu catalog có sẵn.
            </p>
          )}

          {showCatalogColors && (
            <section
              id={catalogListId}
              aria-label="Màu có sẵn trong catalog"
              style={{ marginTop: 10, display: "grid", gap: 8 }}
            >
              <label
                className="wizard-color-picker__search"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  padding: "5px 8px",
                }}
              >
                <Search size={15} color="var(--text-muted)" aria-hidden="true" />
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Tìm màu..."
                  aria-label="Tìm màu trong catalog"
                  style={{
                    border: 0,
                    background: "transparent",
                    width: "100%",
                    minWidth: 0,
                    minHeight: 28,
                    color: "var(--text-primary)",
                    fontSize: "0.8rem",
                  }}
                />
              </label>
              <div
                style={{ display: "grid", gap: 6, maxHeight: 220, overflowY: "auto" }}
                aria-live="polite"
              >
                {catalogError && (
                  <div
                    className="wizard-color-picker__catalog-error"
                    role="alert"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: "8px 10px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid rgba(220,38,38,0.25)",
                      background: "rgba(220,38,38,0.06)",
                      fontSize: "0.75rem",
                    }}
                  >
                    <AlertTriangle size={15} aria-hidden="true" />
                    <span style={{ flex: 1 }}>{catalogError}</span>
                    {onRetryCatalog && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "4px 8px", fontSize: "0.7rem" }}
                        onClick={onRetryCatalog}
                      >
                        Thử lại
                      </button>
                    )}
                  </div>
                )}
                {addableColors.map((color) => {
                  const isAdding = addingColorKey === color.catalogColorKey;
                  return (
                    <div
                      className="wizard-color-picker__catalog-item"
                      key={color.catalogColorKey}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "16px minmax(0, 1fr) auto",
                        alignItems: "center",
                        gap: 8,
                        minWidth: 0,
                        padding: "8px 10px",
                      }}
                    >
                      <span
                        style={{
                          width: 15,
                          height: 15,
                          borderRadius: "50%",
                          background: color.hex,
                          border: "1px solid var(--border-hover)",
                        }}
                      />
                      <div style={{ minWidth: 0, display: "grid", gap: 2 }}>
                        <span style={{ fontSize: "0.78rem", fontWeight: 700 }}>{color.name}</span>
                        <span
                          className="wizard-color-picker__catalog-sizes"
                          title={color.availableSizes.join(", ")}
                          style={{
                            color: "var(--text-secondary)",
                            fontSize: "0.68rem",
                            lineHeight: 1.35,
                            overflowWrap: "anywhere",
                          }}
                        >
                          {color.availableSizes.join(", ")}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-primary wizard-color-picker__add-button"
                        style={{
                          minHeight: 32,
                          padding: "5px 10px",
                          fontSize: "0.72rem",
                          whiteSpace: "nowrap",
                        }}
                        disabled={isAdding}
                        onClick={() => void onAddColor(color)}
                      >
                        {isAdding ? "Đang thêm..." : "Thêm"}
                      </button>
                    </div>
                  );
                })}
                {!catalogError && addableColors.length === 0 && (
                  <p style={{ margin: 0, fontSize: "0.75rem", opacity: 0.6 }}>
                    Không còn màu mới để thêm vào listing.
                  </p>
                )}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
