# HC-05: Announce upload activity and per-file outcomes

Status: ready-for-agent
Severity: Medium
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

During a delayed upload the disabled button still reads “Upload file”; no upload status or progress indicator appears. Start at `apps/web/components/explorer/file-explorer.tsx` and the slow-upload audit probe.

## Acceptance criteria

- [ ] Show and announce upload activity, including current file position/count and the destination folder/workbench.
- [ ] Provide an indeterminate progress indicator while transport does not expose measured progress; show percentages only from actual transport progress.
- [ ] Keep the UI responsive and prevent duplicate submissions while uploads are pending.
- [ ] Report per-file success/failure and preserve existing partial-success handling; successfully uploaded files appear without a page reload.
- [ ] Leave actionable errors visible after completion and support retrying failed files without silently duplicating successful uploads.
- [ ] Keep status understandable with reduced motion and accessible to screen readers without announcing every animation frame.
- [ ] Add delayed-upload, multiple-file, partial-failure and retry browser coverage; update the audit probe to assert the improved behavior.

## Scope and dependencies

Coordinate feedback wording and upload state with [MVP 43](../../mvp/issues/43-chat-file-mentions-and-drop.md), which adds composer uploads. This ticket covers the Explorer upload path; do not implement chat attachments here.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.
