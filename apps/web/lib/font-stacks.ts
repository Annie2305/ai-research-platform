/**
 * The font stacks from app/globals.css (HC-11) as authored, for code that needs the string itself (Mermaid).
 * Computed styles are no substitute: Chromium serializes BlinkMacSystemFont as system-ui. Keep both in sync;
 * typography.test.ts fails when they differ.
 */
export const UI_FONT_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Roboto, Ubuntu, Cantarell, "Liberation Sans", "Helvetica Neue", Arial, "PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", "Noto Sans TC", "Source Han Sans TC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei", "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
export const MONO_FONT_STACK = '"Sarasa Mono TC", "Noto Sans Mono CJK TC", "WenQuanYi Zen Hei Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, "Cascadia Mono", "DejaVu Sans Mono", "Liberation Mono", "Noto Sans Mono", "PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", "Noto Sans TC", "Source Han Sans TC", "WenQuanYi Zen Hei", monospace';
