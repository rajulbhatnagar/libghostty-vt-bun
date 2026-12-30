// Calls the libghostty-vt functions that take a struct by value, which Bun's FFI cannot pass.
//
// Each of the first functions here takes a pointer to the struct instead. It is not linked to the library: the first argument is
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

// The library's callbacks that return a struct by value, or are handed one. Bun cannot make those. So each one here is what
// the library calls, and it calls one that Bun can make.

/** What the userdata of a terminal points to. Each writes its answer to `out`, which starts out empty. */
typedef struct {
  void (*enquiry)(GhosttyTerminal terminal, GhosttyString* out);
  void (*xtversion)(GhosttyTerminal terminal, GhosttyString* out);
} Questions;

EXPORT GhosttyString helper_enquiry(GhosttyTerminal terminal, void* userdata) {
  GhosttyString answer = {0};
  ((const Questions*)userdata)->enquiry(terminal, &answer);
  return answer;
}

EXPORT GhosttyString helper_xtversion(GhosttyTerminal terminal, void* userdata) {
  GhosttyString answer = {0};
  ((const Questions*)userdata)->xtversion(terminal, &answer);
  return answer;
}

/** What the userdata of a paste points to. It writes the data of one kind to `out`. */
typedef struct {
  bool (*read)(const GhosttyString* mime, GhosttyString* out);
} Contents;

EXPORT bool helper_read_mime(void* userdata, GhosttyString mime, GhosttyWriter writer) {
  GhosttyString data = {0};
  if (!((const Contents*)userdata)->read(&mime, &data)) return false;
  return data.len == 0 || writer.write(writer.userdata, data.ptr, data.len);
}
