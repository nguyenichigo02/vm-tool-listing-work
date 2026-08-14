# Two Broad-Niche POD Designs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce and verify two original POD graphics with matched light/dark variants.

**Architecture:** Generate one dark-garment master per idea with the built-in image generator on a removable flat chroma background. Create each light-garment asset as a constrained edit of its master, remove backgrounds locally, copy final assets into one run folder, and record prompts plus verification notes.

**Tech Stack:** Built-in image generation, PNG, local chroma-key removal helper, image metadata/alpha inspection.

## Global Constraints

- No app code changes and no Git commit.
- Exact text and composition come from the approved spec.
- Light/dark variants share geometry.
- Final artwork has transparent background and no mockup.
- Preliminary IP status is not legal clearance.

---

### Task 1: Solo Branch Society artwork pair

**Files:**
- Create: `output/pod-design-trials/20260813-two-broad-niche-designs/solo-branch-society-dark.png`
- Create: `output/pod-design-trials/20260813-two-broad-niche-designs/solo-branch-society-light.png`

**Interfaces:**
- Consumes: approved composition and color tokens from the spec.
- Produces: two transparent PNG assets with identical composition.

- [x] Generate the dark-garment master with transparent output.
- [x] Inspect exact text, hierarchy, botanical structure and star count.
- [x] Create the light-garment palette edit while preserving composition.
- [x] Restore transparency from the master alpha mask and validate alpha/edge quality.

### Task 2: Center Found artwork pair

**Files:**
- Create: `output/pod-design-trials/20260813-two-broad-niche-designs/center-found-chaos-pending-dark.png`
- Create: `output/pod-design-trials/20260813-two-broad-niche-designs/center-found-chaos-pending-light.png`

**Interfaces:**
- Consumes: approved diagram, wording, equation and color tokens from the spec.
- Produces: two transparent PNG assets with identical technical composition.

- [x] Generate the dark-garment master with transparent output.
- [x] Inspect exact text, three mass labels, centroid crosshair, vectors and equation.
- [x] Create the light-garment palette edit while preserving composition.
- [x] Restore transparency from the master alpha mask and validate alpha/edge quality.

### Task 3: Handoff package

**Files:**
- Create: `output/pod-design-trials/20260813-two-broad-niche-designs/design-brief-and-prompts.md`
- Create: `output/pod-design-trials/20260813-two-broad-niche-designs/verification.md`

**Interfaces:**
- Consumes: four inspected PNG assets.
- Produces: reproducible prompt record and honest quality report.

- [x] Record canonical prompts, palette adapters and preliminary IP caveat.
- [x] Record dimensions, color mode, alpha bounds and visual inspection results.
- [x] Render the four files in the final response.
