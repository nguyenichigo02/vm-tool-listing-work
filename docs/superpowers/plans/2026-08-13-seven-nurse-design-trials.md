# Seven Nurse Design Trials Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generate, persist, and visually assess seven original nurse apparel concept boards.

**Architecture:** Generate each concept independently from the shared specification, copy the selected result into one run folder, and record evidence/risk plus PASS/REVISE QA. Each concept is isolated so a failed board can be regenerated without changing the others.

**Tech Stack:** Built-in image generation, local image inspection, Markdown research and QA artifacts.

## Global Constraints

- Do not commit.
- Follow `docs/superpowers/specs/2026-08-13-seven-nurse-design-trials.md` exactly.
- One board per concept; do not combine concepts.
- Preserve light/dark composition parity and exact text.
- Never hide text errors or prohibited symbols in QA.

---

### Task 1: Generate the seven concept boards

**Files:**
- Create: `output/pod-design-trials/20260813-seven-concepts/quiet-confidence-workwear-board.png`
- Create: `output/pod-design-trials/20260813-seven-concepts/pulse-path-board.png`
- Create: `output/pod-design-trials/20260813-seven-concepts/moonlit-rounds-board.png`
- Create: `output/pod-design-trials/20260813-seven-concepts/care-across-coordinates-board.png`
- Create: `output/pod-design-trials/20260813-seven-concepts/pinning-day-orbit-board.png`
- Create: `output/pod-design-trials/20260813-seven-concepts/study-to-scrubs-board.png`
- Create: `output/pod-design-trials/20260813-seven-concepts/pre-round-ritual-board.png`

**Interfaces:**
- Consumes: the seven concept briefs and shared visual tokens.
- Produces: seven independent, inspectable high-resolution PNG boards.

- [ ] **Step 1:** Generate Quiet Confidence Workwear and inspect exact text and workwear-label mechanic.
- [ ] **Step 2:** Generate Pulse & Path and inspect the non-heart signal-to-route transformation.
- [ ] **Step 3:** Generate Moonlit Rounds and inspect the lunar timeline without Halloween tropes.
- [ ] **Step 4:** Generate Care Across Coordinates and inspect both city/coordinate variable blocks.
- [ ] **Step 5:** Generate Pinning Day Orbit and inspect the original pin/orbit milestone treatment.
- [ ] **Step 6:** Generate Study to Scrubs and inspect all four stage labels and icons.
- [ ] **Step 7:** Generate Pre-Round Ritual and inspect the three-step steam timeline without dosage language.

### Task 2: Write evidence and visual QA

**Files:**
- Create: `output/pod-design-trials/20260813-seven-concepts/research-notes.md`
- Create: `output/pod-design-trials/20260813-seven-concepts/prompts.md`
- Create: `output/pod-design-trials/20260813-seven-concepts/qa-notes.md`

**Interfaces:**
- Consumes: current public research, original observations, and all seven boards.
- Produces: traceable interpretation, final prompts, and one PASS/REVISE verdict per board.

- [ ] **Step 1:** Separate observed marketplace patterns from inference and recommendation.
- [ ] **Step 2:** Record the final prompt for every retained board.
- [ ] **Step 3:** Inspect exact text, prohibited motifs, hierarchy, composition parity, and obvious image artifacts.
- [ ] **Step 4:** Rank which concepts should proceed to production artwork and which require revision.
