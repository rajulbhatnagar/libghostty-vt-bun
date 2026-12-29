/** How the cursor is drawn. `blockHollow` is the outline that a window without focus usually shows. */
export type CursorStyle = "bar" | "block" | "underline" | "blockHollow";

/** In the library's order. A test compares them. */
export const CURSOR_STYLES: readonly CursorStyle[] = ["bar", "block", "underline", "blockHollow"];
