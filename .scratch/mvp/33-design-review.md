# Design review: Settings and Library follow-up

## Summary

Rating after changes: **Good** within the reviewed surfaces. This is a React/Next.js desktop web research workspace: the design should keep attention on research, make configuration responsibilities clear, and let frequent actions feel quiet and immediate. Apple HIG foundations inform this review; native macOS window/menu conventions are not requirements for this website.

Artifact: source code and browser interaction checks. The review covers Settings, Library, and the shared dialog presentation used elsewhere. It is not a full-platform accessibility or frame-rate audit.

## Improvements

- **High — duplicate configuration controls.** Settings and Library both exposed skill/tool switches (`apps/web/components/workbench/settings-dialog.tsx`, `library-dialog.tsx`). `settings.md › Best practices`: “Minimize the number of settings you offer.” Settings now owns model/instructions/response parameters; Library owns reusable items and bundles. Settings shows enabled counts and a direct Library action. Existing snapshots keep all their item references when settings are saved. Library only asks for an initial model when no saved configuration exists.
- **High — unstable loading presentation.** The content-sized dialogs initially opened around a loading line, then changed height when forms/lists arrived. `loading.md › Best practices`: “Show something as soon as possible.” `layout.md › Visual hierarchy`: “Group related items to clearly express related information or functions.” Both large panels now have viewport-bounded stable frames, a persistent header, and independent scrolling. Settings no longer fetches the two item catalogues. Browser checks compare the frame before and after delayed loading, including narrow viewports.
- **Medium — distracting, potentially expensive presentation.** The shared dialog combined full-screen backdrop filtering with a 95% zoom. `motion.md › Providing feedback`: “Aim for brevity and precision in feedback animations.” The shared dialog now uses a dim overlay and opacity-only opening/closing (160/100 ms), without zoom or backdrop blur. `motion.md › Best practices`: “Make motion optional.” Reduced motion disables both animations. Removing backdrop filtering addresses a plausible rendering cost; no particular FPS improvement is claimed without profiling on the user's machine.
- **Medium — scanning and keyboard recovery.** The Library was one long undifferentiated scroll. Search and category anchors now remain above the scrolling content. Empty searches report their result count. Dialog triggers restore focus on dismissal; the Settings-to-Library handoff avoids restoring focus into the closing panel. Unsaved settings disable the switch and explain that changes must be saved first. `accessibility.md › Vision` calls for describing interface content for screen readers; `modality.md › Best practices` asks for modal tasks to stay simple and streamlined.

## What works

Preserve semantic light/dark color tokens, system typography, descriptive control names, owner/editor/viewer permissions, explicit bundle previews, and version-conflict recovery. These support the hierarchy, typography and inclusive-color guidance in `layout.md`, `typography.md` and `color.md`. No new visual style or animation dependency is introduced.

## Platform notes

References were read from the invoked apple-design skill: accessibility, layout, typography, color, designing-for-macos, motion, settings, modality, loading, cross-platform translation, and the code-audit guide. Browser checks verify behavior, bounds and computed motion styles; screenshots support visual inspection. Contrast values and physical-device animation frame times were not measured, so neither is reported as a confirmed finding.
