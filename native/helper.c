// Calls the libghostty-vt functions that take a struct by value, which Bun's FFI cannot pass.
//
// Each function here takes a pointer to the struct instead. It is not linked to the library: the first argument is
// the address of the library's own function, so one library can be swapped for another without building this again.
// `scripts/build-library.ts` compiles it against the library's headers, which is where the types below come from.
#include <ghostty/vt.h>

#ifdef _WIN32
#define EXPORT __declspec(dllexport)
#else
#define EXPORT __attribute__((visibility("default")))
#endif

/** `address` as a pointer to the function `name`, with the type the header gives it. */
#define TYPED(name, address) ((__typeof__(&name))(address))

EXPORT GhosttyResult helper_terminal_scroll_viewport(void* address, GhosttyTerminal terminal, const GhosttyTerminalScrollViewport* behavior) {
  return TYPED(ghostty_terminal_scroll_viewport, address)(terminal, *behavior);
}

EXPORT GhosttyResult helper_terminal_grid_ref(void* address, GhosttyTerminal terminal, const GhosttyPoint* point, GhosttyGridRef* out_ref) {
  return TYPED(ghostty_terminal_grid_ref, address)(terminal, *point, out_ref);
}

EXPORT GhosttyResult helper_terminal_grid_ref_track(void* address, GhosttyTerminal terminal, const GhosttyPoint* point, GhosttyTrackedGridRef* out_ref) {
  return TYPED(ghostty_terminal_grid_ref_track, address)(terminal, *point, out_ref);
}

EXPORT GhosttyResult helper_tracked_grid_ref_set(void* address, GhosttyTrackedGridRef ref, GhosttyTerminal terminal, const GhosttyPoint* point) {
  return TYPED(ghostty_tracked_grid_ref_set, address)(ref, terminal, *point);
}

EXPORT GhosttyResult helper_terminal_selection_contains(void* address, GhosttyTerminal terminal, const GhosttySelection* selection, const GhosttyPoint* point, bool* out_contains) {
  return TYPED(ghostty_terminal_selection_contains, address)(terminal, selection, *point, out_contains);
}

EXPORT GhosttyResult helper_key_event_set_utf8(void* address, GhosttyKeyEvent event, const GhosttyString* utf8) {
  return TYPED(ghostty_key_event_set_utf8, address)(event, *utf8);
}

EXPORT GhosttyResult helper_key_event_set_win32(void* address, GhosttyKeyEvent event, const GhosttyKeyEventWin32* win32) {
  return TYPED(ghostty_key_event_set_win32, address)(event, *win32);
}

EXPORT GhosttyResult helper_mouse_event_set_position(void* address, GhosttyMouseEvent event, const GhosttyMousePosition* position) {
  return TYPED(ghostty_mouse_event_set_position, address)(event, *position);
}

/** Gives the library the one text there is to paste, which `userdata` points to. */
static bool read_text(void* userdata, GhosttyString mime, GhosttyWriter writer) {
  (void)mime;
  const GhosttyString* text = userdata;
  return writer.write(writer.userdata, text->ptr, text->len);
}

/** Pastes `text`. The library reads it through a callback that is handed structs by value, which Bun's FFI cannot take. */
EXPORT GhosttyResult helper_terminal_paste(void* address, GhosttyTerminal terminal, const GhosttyString* text, bool allow_unsafe, bool* out_pasted) {
  static const char plain[] = "text/plain";
  const GhosttyString mime = {.ptr = (const uint8_t*)plain, .len = sizeof(plain) - 1};
  GhosttyPaste paste = GHOSTTY_INIT_SIZED(GhosttyPaste);
  paste.source = GHOSTTY_PASTE_SOURCE_TEXT;
  paste.mimes = &mime;
  paste.mimes_len = 1;
  paste.reader.read = read_text;
  paste.reader.userdata = (void*)text;
  paste.allow_unsafe = allow_unsafe;
  return TYPED(ghostty_terminal_paste, address)(terminal, &paste, out_pasted);
}
