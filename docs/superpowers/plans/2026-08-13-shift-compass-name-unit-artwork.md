# Shift Compass + Name Unit Frame Artwork Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce and visually verify two Modern Clinical Utility POD concept boards with matched light/dark garment variants.

**Architecture:** Each concept is generated independently from the approved specification, then inspected for text, composition, originality, and variant parity. Generated finals are copied into one project output directory with their final prompts and evaluation notes.

**Tech Stack:** Built-in image generation, local image inspection, Markdown QA notes.

## Global Constraints

- Do not commit.
- Use two spot-color equivalents per garment variant.
- Preserve exact wording and layout between light and dark variants.
- Avoid hospital logos, Red Cross emblems, existing slogans, brand marks, gradients, and copied marketplace compositions.
- Treat outputs as concept-validation mockups, not print-ready separations.

---

### Task 1: Shift Compass concept board

**Files:**
- Create: `output/pod-design-trials/20260813-modern-clinical-utility/shift-compass-board.png`
- Create: `output/pod-design-trials/20260813-modern-clinical-utility/prompts.md`

**Interfaces:**
- Consumes: `docs/superpowers/specs/2026-08-13-shift-compass-name-unit-design.md`
- Produces: one inspectable two-garment concept board.

- [ ] **Step 1:** Generate the two-garment Shift Compass presentation board with exact labels.
- [ ] **Step 2:** Inspect text accuracy, Red Cross avoidance, color count, hierarchy, and light/dark parity.
- [ ] **Step 3:** If a critical defect exists, make one targeted regeneration; otherwise retain the first result.
- [ ] **Step 4:** Copy the selected final into the output directory and record its final prompt.

### Task 2: Name + Unit Frame concept board

**Files:**
- Create: `output/pod-design-trials/20260813-modern-clinical-utility/name-unit-frame-board.png`
- Modify: `output/pod-design-trials/20260813-modern-clinical-utility/prompts.md`

**Interfaces:**
- Consumes: the shared design specification and sample variables `EMILY, RN` plus `INTENSIVE CARE UNIT`.
- Produces: one inspectable personalized two-garment concept board.

- [ ] **Step 1:** Generate the two-garment Name + Unit Frame presentation board with exact sample text.
- [ ] **Step 2:** Inspect spelling, name hierarchy, unit readability, frame behavior, originality, and light/dark parity.
- [ ] **Step 3:** If a critical defect exists, make one targeted regeneration; otherwise retain the first result.
- [ ] **Step 4:** Copy the selected final into the output directory and append its final prompt.

### Task 3: Final visual QA

**Files:**
- Create: `output/pod-design-trials/20260813-modern-clinical-utility/qa-notes.md`

**Interfaces:**
- Consumes: both selected presentation boards.
- Produces: a PASS/REVISE verdict per concept with concrete defects and next production step.

- [ ] **Step 1:** Confirm both files exist and can be opened.
- [ ] **Step 2:** Compare the light/dark variants for shared wording, character, proportions, hierarchy, and composition.
- [ ] **Step 3:** Record exact text deviations, artifacts, or originality concerns without concealing failures.
- [ ] **Step 4:** Recommend whether each concept should proceed to transparent print artwork or receive one art-direction revision.

