# Work manifest

## Change

Keep own-lane decision parks eligible when a replacement attempt has no newer
movement timestamp. Preserve decision text when a pause reminder shares its
agenda line, and include the decision attempt in the agenda version when that
line also reports a persisted stall.

## Legatus validation window

Run these focused test files:

- `src/lib/monitor/seatTickSources.test.ts`
- `src/lib/monitor/seatTick.test.ts`

Run the project typecheck once:

- `bun scripts/local-gate.ts check-step types`

These checks were not run in this stage, as required by the task.
