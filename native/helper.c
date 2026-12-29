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
