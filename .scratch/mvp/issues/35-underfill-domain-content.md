# 35: Underfill domain content for the bundle

**What to build:** The Product Owner (or a domain expert they name) provides the real content of the `underfill` Domain Bundle: what the skills should teach the agent, which simulation parameter presets are useful, which analyses researchers repeat, and the standard prompts. Use synthetic or non-confidential content only (RA-01 scope).

**Blocked by:** None (can start immediately)

**Status:** ready-for-human

- [ ] Skill text for the underfill domain supplied (within the D-07 caps)
- [ ] A list of simulation presets with their fixed parameters and a one-line purpose each
- [x] A list of repeatable analyses to ship as script tools, with inputs and expected outputs
- [ ] `system` and `message` prompts supplied
- [x] Confirmation that none of the content is confidential

## Comments

### 2026-11-19: first content from the Product Owner

The Product Owner supplied the content below (verbatim) on 2026-11-18. It is not confidential, and the names (M1 test pair, Test 1 / Test 2) may be used as they are (Product Owner, 2026-11-19). All numbers are synthetic.

What it covers, per checkbox:
- **Analyses:** met (run a recipe, compare two recipes per pass, compare a simulation with a static experiment, report a cancelled/failed/timed-out job, each with expected outputs).
- **Confidentiality:** met.
- **Skill text:** the "What the agent should know" section is the basis; ticket 34 turns it into skill text within the D-07 caps.
- **Presets:** two workflow presets (Quick preview, Detailed run) with their purpose. Fixed solver parameters are left to engineering, so ticket 34 uses mock-schema values marked as placeholders.
- **Prompts:** example `message` prompts are in the requests table. No `system` prompt was supplied: ticket 34 drafts one from this content and marks it for Product Owner review.

Use: ticket **21** builds the mock simulator fixtures from it (distinct per-pass results for Test 1/Test 2 with C/E 1.05 vs 1.35 after Pass 1 and 1.10 vs 1.20 after Pass 2; 94% simulated vs 96% measured fill; cancel/timeout/failure outcomes; time-series data for Detailed run) without changing the Simulator Service request schema. Ticket **34** builds the bundle from it.

For Ticket 35, I'd start with three workflows that UF engineers repeat: **run a recipe, compare two recipes, and compare a simulation with an experiment**. The most useful comparison fixture is our current M1 test pair. Test 1 has a more balanced flow front. Test 2 has a different center-to-edge (C/E) ratio and was selected to see whether the simulator can reproduce that difference. In the mock, give the two cases distinct per-pass results so we can check whether the agent retrieves and explains them correctly.

#### What the agent should know

- A run uses a **layout, a dispensing recipe, and material properties**. Use the exact Workbench file versions selected for the run. Keep the job ID, input version IDs, preset version, any overrides, and output file versions together in the run record.
- A recipe can have multiple dispensing passes with dwell time between them. Compare flow fronts at the **same pass and observation point**, such as after the dwell following Pass 1. Use the simulator's reported C/E ratio until the engineering team confirms the calculation and sampling convention.
- Static experiment data supports comparisons at the available observation points, such as fill percentage or front distance. Flow speed and fill time require suitable time-resolved data. Report a metric as unavailable when its required data is missing.
- Store run results and analysis in the Workbench so engineers can review them. An engineer must approve a generated or revised recipe before it is saved as an approved recipe.

#### Proposed presets

| Preset | Engineer uses it to | Mock behavior |
|---|---|---|
| **Quick preview** | Check a recipe and inspect the filled area and flow front after each pass | Return a small, deterministic result with a summary and per-pass snapshots |
| **Detailed run** | Compare recipes or review results against an experiment | Return per-pass front distances, C/E ratios, fill percentage, and void indicators. Include time-series data in fixtures that support dynamic comparison |

These are proposed workflow presets. Use the existing Simulator Service contract for the actual request schema and leave production solver settings for engineering confirmation.

#### Example requests and expected results

| What an engineer might ask | What Claude should test |
|---|---|
| "Run Recipe A v3 with Layout L1 v2 and Material M1 v1. Save the result in this Workbench." | Submit those exact versions, track the job, and save the outputs with lineage. If Recipe A v4 appears during the run, the result still points to v3. |
| "Compare Test 1 and Test 2 after each pass. Where do their flow fronts differ most?" | Hold layout and material fixed in the fixture. Set mock C/E ratios to **1.05 vs. 1.35 after Pass 1** and **1.10 vs. 1.20 after Pass 2**. Expect the agent to identify Pass 1 as the largest difference. Report any mock void indicator separately. |
| "Compare this run with the static inspection for the same recipe." | At a matched observation point, return **94% simulated fill vs. 96% measured fill**. Expect the agent to report **2 percentage points lower** and mark flow speed and fill time unavailable for this fixture. Link the experiment file version in the comparison report. |
| "The job is taking too long. Cancel it and tell me what happened." | Report the terminal status returned by the service and retain the run record. For cancellation, timeout, and failure fixtures, verify that the agent reports the correct outcome and saves no result as a successful run. |

All numbers above are synthetic. The C/E calculation, observation-point conventions, and production preset values still need engineering confirmation. Recipe generation, optimization, interruption recovery, and process-window analysis can build on these workflows once the run and comparison paths are working.

#### Confidentiality

Product Owner, 2026-11-19: not confidential; the names (M1 test pair, Test 1 / Test 2) may be used as-is.


**2026-12-07 (orchestrator, from ticket 36):** bundle 0.2.0 ships two analysis script tools built from the analyses above (`compare-recipes`, `compare-experiment`). There was no static-experiment file format, so ticket 36 defined a synthetic one (documented in the tool description and the script). It needs Product Owner / engineering sign-off along with the C/E and observation-point conventions.
