# Workspace visual direction (ticket 41)

Product Owner approved indigo and mint, with right-aligned user bubbles and left-aligned agent cards. Keep the three-column research workspace compact, with system fonts and restrained decoration.

The shared semantic tokens live in `apps/web/app/globals.css`. Indigo `primary` identifies actions and focus; mint `accent` identifies hover and selection. `secondary` supplies the user bubble; `card` supplies saved and streaming agent messages. Labels and alignment supplement colour. Tools and interruption notes retain their explicit status labels.

Light: background #f7f8fc, foreground #20243b, primary #4946c7 on white, secondary #e8ecfa with #30385a, muted text #536078. Dark: background #141827, foreground #edf0fa, primary #b8b4ff with #222046, secondary #2b3350 with #edf0fa, muted text #b6c0d7. Normal text pairs meet WCAG AA 4.5:1.

Use 12px panel labels, 14px body copy, 4px spacing increments and 18px message corner radii with softened 8px conversation corners. Keep animations optional under reduced motion. Document previews preserve the document's own appearance; application chrome uses the active theme. Preferences use guarded browser storage only.

The ticket 41 feedback pass places speaker labels outside the bubbles, removes message borders, uses 14px/16px bubble padding and relaxed line height, and separates messages by 20px. User messages occupy at most 86% of the column; agent messages at most 96%. The composer uses rounded 16px corners. The Next.js development indicator is disabled because its Preferences theme applies only to developer tools and confuses the platform-wide theme control.
