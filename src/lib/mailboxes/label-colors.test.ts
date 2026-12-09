import { describe, expect, it } from "vitest";
import {
  GMAIL_LABEL_COLOR_PALETTE,
  isValidHexColor,
  resolveLabelColors,
} from "./label-colors";

describe("Gmail label color helpers", () => {
  it("validates 6-digit hex colors", () => {
    expect(isValidHexColor("#fce8e6")).toBe(true);
    expect(isValidHexColor("#1A73E8")).toBe(true);
    expect(isValidHexColor("#fff")).toBe(false);
    expect(isValidHexColor("red")).toBe(false);
    expect(isValidHexColor(null)).toBe(false);
  });

  it("uses saved custom colors when both background and text colors are valid", () => {
    const resolved = resolveLabelColors({
      name: "REPLACE/REFUND",
      backgroundColor: "#d93025",
      textColor: "#ffffff",
    });
    expect(resolved).toEqual({
      backgroundColor: "#d93025",
      textColor: "#ffffff",
      dotColor: "#d93025",
      isCustom: true,
    });
  });

  it("deterministically assigns distinct readable colors when no custom color is stored", () => {
    const first = resolveLabelColors({ name: "COLLABORATION" });
    const second = resolveLabelColors({ name: "COLLABORATION" });
    const distinctColors = new Set(
      ["COLLABORATION", "REPLACE/REFUND", "WHOLESALE", "FEEDBACK", "IDEA-CUSTOMER"].map(
        (name) => resolveLabelColors({ name }).backgroundColor,
      ),
    );

    expect(first).toEqual(second);
    expect(first.isCustom).toBe(false);
    expect(isValidHexColor(first.backgroundColor)).toBe(true);
    expect(isValidHexColor(first.textColor)).toBe(true);
    expect(isValidHexColor(first.dotColor)).toBe(true);
    expect(distinctColors.size).toBeGreaterThanOrEqual(3);
  });

  it("exposes 24 valid Gmail color presets", () => {
    expect(GMAIL_LABEL_COLOR_PALETTE).toHaveLength(24);
    for (const preset of GMAIL_LABEL_COLOR_PALETTE) {
      expect(isValidHexColor(preset.backgroundColor)).toBe(true);
      expect(isValidHexColor(preset.textColor)).toBe(true);
      expect(isValidHexColor(preset.dotColor)).toBe(true);
    }
  });
});
