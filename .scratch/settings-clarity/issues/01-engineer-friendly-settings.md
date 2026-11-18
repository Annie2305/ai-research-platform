# 01: Engineer-friendly Settings and simpler pane labels

Status: done
Source: Product Owner request, 2026-11-15.

Make Settings easier for fab engineers to understand and keep its field boundaries consistent. Technical generation controls should not dominate everyday use. Remove apparent duplication of Library items and explain configuration versions in user terms.

- [x] Rename the Chat and Threads panes consistently, including accessible controls and help text.
- [x] Show model and workbench instructions first; keep token limits and reasoning effort under advanced settings with plain-language help.
- [x] Explain saved configuration revisions under Saved changes, and use Save changes as the main action.
- [x] Keep skills, tools and prompts in Library; Settings saves preserve their existing immutable references.
- [x] Use consistent input borders, radii and backgrounds in both themes; save actions stay visible while content scrolls.
- [x] Preserve owner permissions, explicit save, draft lifetimes and stale-save conflict recovery; verify desktop, compact layout and real-backend saves.

## Comments

2026-11-15 — Implementation is isolated to frontend components and related tests. Claude's ongoing ticket 16 storage work is excluded. Browser tests use dedicated ports (web 25000, mock 29080, content 29081) and a separate Next output directory.

Implementation and validation:

- Model and Instructions are the everyday controls. Optional response limits and reasoning effort live under Advanced response settings, use the original model defaults when unset, and retain validation. Failed advanced drafts reopen their fields so errors remain reachable.
- Removed the Library summary, item counts and shortcut from Settings. Library remains the sole place for managing skills, tools, prompts and bundles. Settings still round-trips those references unchanged; `library-real.spec.ts` verifies schema-2 prompts and bundle provenance survive a Settings save.
- Replaced Current version / Save new version with Save changes and a collapsed Saved changes history. The explanation distinguishes a saved configuration revision from a model version and says past runs retain their original setup. Dates use Intl formatting. Clean saved setups cannot be saved again without changes; a first configuration can still be created.
- Shared field styling gives model, instructions, response limit and reasoning controls the same border color/width, radius and background in light and dark themes. Removed nested Library framing. Save/discard/status/errors now sit in a persistent footer below the scroll area, following the existing save-footer convention; no autosave. Draft retention, read-only access, original If-Match, discard and conflict reload remain intact.
- Renamed visible pane headers, region/list names, resize/collapse controls and related help text to Chat and Threads. Updated browser selectors accordingly; internal session/runtime names and contracts are unchanged.
- The full mock browser run passed 107 cases initially; four preview/demo checks expected the default content port while this session used isolated ports. Added `E2E_CONTENT_ORIGIN` in the test helper (default unchanged), retaining exact origin/path checks, and reran all four successfully: 111/111 covered. One focused Settings loading assertion was updated to its new wording before the full run.
- `npm run test -w @arp/web`: 11/11. `npm run typecheck -w @arp/web`: pass. ESLint over changed frontend components and E2E tests: pass. `NEXT_DIST_DIR=.next-settings-build npm run build -w @arp/web`: pass.
- Real browser suite: 35/35, using the current ticket-16 backend with an isolated database `arp_e2e_settings_clarity`, Redis db 6, API 29090, web 25000, mock 29080/content 29081 and filesystem objects under `/private/tmp/arp-settings-clarity-objects`. Includes live Settings validation, save/history/conflicts, viewer permissions and preserved Library references.
- New browser coverage verifies technical controls/history are collapsed initially, Library controls are absent, all four field borders match in both themes, and at 390×844 / 720×450 save controls remain on screen, keyboard-reachable and below the focused scrolling field. Existing stable-frame/reduced-motion tests pass; desktop Settings screenshot inspected.
- Temporary test configurations, build output and test artifacts are removed afterwards. No ticket-16 backend, dependency, contract, Compose, storage convention or owner-file changes are included in this commit.

- Updated healthcheck probe selectors for Instructions and Threads; all five probes pass on the isolated mock stack.
