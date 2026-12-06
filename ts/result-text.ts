/** Storable text is unchanged; lone surrogates become U+FFFD, then NULs go (replacement first, so removing NUL cannot join two lone surrogates). */
export function sanitizeResultText(text: string): string {
  return text.replace(/[\uD800-\uDFFF]/gu, "�").replaceAll("\0", "");
}
