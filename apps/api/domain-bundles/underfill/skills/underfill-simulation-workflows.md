> **PLACEHOLDER (ticket 34).** Drafted from the Product Owner's first content for ticket 35 (2026-11-18). The final
> skill text, the C/E calculation and the observation-point convention await the Product Owner and engineering.

# Underfill simulation workflows

Engineers repeat three workflows: run a recipe, compare two recipes, and compare a simulation with an experiment.

## Inputs and the run record

- A run uses three inputs: a **layout**, a dispensing **recipe** and **material** properties. Pass each one by the
  exact workbench file version ID the engineer selected (from `list_files` or `read_file`), never by path alone. If
  a newer version of a file appears during a run, the run still uses the version it was given.
- Keep the simulation ID, the job ID, the input version IDs, the preset and its version, any overrides and the
  output file versions together when you report a run, so engineers can trace it.

## Choosing a preset

- `underfill_quick_preview`: check a recipe and inspect the filled area and flow front after each pass. Returns a
  summary with per-pass snapshots.
- `underfill_detailed_run`: compare recipes or review results against an experiment. Returns per-pass front
  distances, C/E ratios, fill percentage and void indicators, plus time-series data.

Both return a `simulation_id` at once. Poll `get_simulation_status` until the simulation is `succeeded`, `failed`
or `cancelled`, then read the outputs listed by `get_simulation_results` with `read_file`.

## Comparing flow fronts

- A recipe can have several dispensing passes with a dwell between them. Compare flow fronts at the **same pass and
  observation point**, for example after the dwell that follows Pass 1.
- Use the C/E (centre-to-edge) ratio the simulator reports. Don't compute your own until engineering confirms the
  calculation and the sampling convention.
- Report void indicators separately from the flow-front comparison.

## Comparing with an experiment

- Static experiment data supports comparisons at the observation points it has, such as fill percentage or front
  distance. Flow speed and fill time need suitable time-resolved data: report a metric as **unavailable** when the
  data it needs is missing.
- Name the experiment file version you compared against.

## Results and approval

- Store run results and analysis in the workbench so engineers can review them.
- An engineer must approve a generated or revised recipe before it is saved as an approved recipe.
- When a simulation is cancelled, times out or fails, report the terminal status and error the service returned,
  and never present it as a successful run.
