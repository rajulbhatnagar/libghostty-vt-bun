# Surface: what the library has, and what to bind

Counted from the libghostty-vt 1.1.0 headers: **216 functions, 87 enums, 63 structs, 31 callback types**. The Linux library exports 211 of the functions, exactly the header list without the 5 that exist only for WebAssembly.

"First" is the first release, "Second" the one after. "Later" would be bound when a use needs it, but nothing is left there. "Never" has a better way. `scripts/generate.ts` reads these marks from the lists under "Every function", and stops if a function is missing from them.

| Group | Functions | First | Second | Later | Never | Why |
|---|---:|---:|---:|---:|---:|---|
| Terminal: create, feed, resize, settings | 18 | 9 | 6 | 0 | 3 | First release needs 9. Writing up to a boundary, the unfinished sequence, and compressing came with step 11. |
| Screen and cells | 43 | 22 | 9 | 0 | 12 | The core of the package, with single-cell lookups. References that follow a cell, and where to draw images, come second. Split updates, `get_multi` for rows and cells, and calls for each cell gain nothing here: see below. Style helpers are plain JavaScript. |
| Text, VT and HTML export | 7 | 4 | 0 | 0 | 3 | The caller-buffer call covers everything. Output includes history unless a selection is set. The allocating and streaming forms are never needed. |
| Selection | 19 | 0 | 19 | 0 | 0 | Needed only for a UI with a mouse. |
| Search | 10 | 0 | 10 | 0 | 0 | Finding text in history. |
| Key, mouse, focus and paste input | 44 | 0 | 32 | 0 | 12 | Driving a program needs it. The getters are never bound: they return what JavaScript just set. |
| Replies: colour scheme, size, modes | 3 | 0 | 3 | 0 | 0 | Stand-alone encoders, for telling a program that something changed when it has not asked. A terminal answers questions itself, but about colour scheme and size only once their callbacks are set. |
| OSC and SGR parsing | 17 | 0 | 12 | 0 | 5 | For a sequence without a terminal around it. The 5 are for languages that cannot read a struct, or not needed because every attribute is read at once. |
| Snapshot | 12 | 0 | 8 | 0 | 4 | Saving a terminal and loading it again. Marked experimental: the byte format may change in any release. |
| Kitty graphics | 17 | 0 | 12 | 0 | 5 | For a program that draws the terminal itself. One call gives what four others give one by one, so those are left out. |
| Colour and Unicode helpers | 13 | 0 | 10 | 0 | 3 | Themes, palettes, contrast, and how wide text is. Two are plain JavaScript here, because that is faster. |
| System hooks | 2 | 0 | 2 | 0 | 0 | Log and PNG hooks. The library has one of each for the whole process. The helper gives each thread its own. |
| Version and layout manifest | 4 | 3 | 0 | 0 | 1 | Load-time checks depend on these. |
| Allocator | 2 | 0 | 1 | 0 | 1 | Not public. The pixels of a PNG must be in memory from `ghostty_alloc`, which the library then frees. A JavaScript allocator called from native code adds risk and gains nothing. The caller-buffer calls avoid `ghostty_free`. |
| WebAssembly only | 5 | 0 | 0 | 0 | 5 | Never. Not in the native library. |
| **Total** | **216** | **38** | **124** | **0** | **54** | |

## Callbacks

| When | Which |
|---|---|
| First (4) | Reply to the program (`write_pty`), bell, title changed, size query |
| Second (8) | Folder changed, colour scheme query, device attributes, render hold, reset, notification, clipboard read and write |
| Second, with step 11 (5) | Progress, program status, shell prompt marks, unknown sequence, window resize |
| Second, through the C helper (3) | Version query and enquiry (step 11). They return a struct by value, which a Bun callback cannot do. So the function in the helper asks a Bun callback for an address and a length, and returns those. Unset, the library reports "libghostty" for the first and sends nothing for the second. The reader that `terminal_paste` takes its data from is handed a struct by value, which a Bun callback cannot take either |
| Second, for every terminal at once (2) | PNG decoder and logger (step 12) |
| Never (9) | 4 allocator, 2 reader and writer, 2 clipboard replies as bound types (the binding calls them), and the source of random numbers. The library has a good one of its own on all eight platforms, and a worse one in its place would be hard to notice |

## Names, next to the Rust bindings

The interface follows [libghostty-rs](https://github.com/uzaaft/libghostty-rs) 0.2.1 (MIT or Apache-2.0). Its names are reused, not its code. If code or documentation text is ever copied, its notice must be kept.

| libghostty-rs | Here | When |
|---|---|---|
| `Terminal::new(cols, rows)` | `new Terminal(cols, rows)` | First |
| `vt_write`, `resize`, `reset`, `scroll_viewport` | `vtWrite`, `resize`, `reset`, `scrollViewport` | First |
| `mode`, `set_mode`, `Mode::...` | `mode`, `setMode`, `Mode....` | First |
| `title()`, `cursor_x()`, `set_scrollback_max_lines()` and other values | Properties: `title`, `cursorX`, `scrollbackMaxLines` | First |
| `on_pty_write`, `on_bell`, `on_title_changed`, `on_size` | `onPtyWrite`, `onBell`, `onTitleChanged`, `onSize`. The terminal is the first argument, as in Rust | First |
| `RenderState::update`, `Snapshot`: `dirty`, `colors`, `cursor`, `clean` | The same names | First |
| `RowIterator`, `next_dirty` | `snapshot.rows` (an array), `snapshot.dirtyRows()` | First |
| `CellIterator`, `select(x)`, `graphemes_utf8`, `style`, `fg_color`, `bg_color` | `row.cells()`, `row.cell(x)`, then `text`, `style`, `fgColor`, `bgColor` | First |
| `cells_raw` | `row.data`, four numbers per cell | First |
| `grid_ref(Point)`, `GridRef`: `cell`, `row`, `style`, `graphemes`, `hyperlink_uri` | `gridRef(point)`, then `cell`, `row`, `style`, `text`, `hyperlinkUri` | First |
| `Formatter`, `Format`, `Extras`, `format_alloc` | `Formatter`, `format()`, with `emit` and `extras` settings | First |
| `error::Error` | `GhosttyError`, with the same names in `code` | First |
| `track_grid_ref`, `TrackedGridRef`: `has_value`, `snapshot`, `point`, `set`. `point_from_grid_ref` | `trackGridRef`, the same names, `pointFromGridRef` | Second |
| `Selection`: `start`, `end`, `rectangle`, `adjust`, `contains`, `equals`, `order`, `to_ordered` | The same names | Second |
| `select`, `select_all`, `select_line`, `select_output`, `select_word`, `select_word_between` | The same names. Where Rust chains `with_...` calls, here an object of options comes last | Second |
| `selection::Gesture`, with `PressEvent`, `DragEvent` and so on | `SelectionGesture`, with `press`, `drag`, `release`, `autoscrollTick`, `deepPress` | Second |
| `Search`: `set_needle`, `feed`, `tick`, `run`, `select_next`, `select_prev`, `matches`, `viewport_matches` | The same names, with `needle` as a property | Second |
| `key::Encoder`, `mouse::Encoder`: `set_options_from_terminal`, the other setters, `encode` | The same names, under `key` and `mouse`. A setter can be followed by another | Second |
| `key::Event`, `mouse::Event` | Plain objects, so there is nothing to close | Second |
| `focus::Event::encode`, `paste::is_safe`, `paste::encode` | `focus.encode`, `paste.isSafe`, `paste.encode` | Second |
| `on_pwd_changed`, `on_color_scheme`, `on_device_attributes`, `on_render_hold`, `on_reset` | `onPwdChanged`, `onColorScheme`, `onDeviceAttributes`, `onRenderHold`, `onReset` | Second |
| `on_desktop_notification`, `continuation_max_bytes`, `enable_resize_pull_scrollback` | `onDesktopNotification`, `continuationMaxBytes`, `resizePullScrollback` | Second |
| `on_clipboard_write`, `on_clipboard_read`, `clipboard_write_max_bytes`. `ClipboardWrite`, `ClipboardRead`, `ClipboardContent`, `ClipboardReplyContent`, `ClipboardReadReply`, `ClipboardLocation` | `onClipboardWrite`, `onClipboardRead`, `clipboardWriteMaxBytes`, and the same names. The callback returns its answer, or a promise for one, where Rust calls `reply` | Second |
| `encode_snapshot`. `snapshot::Decoder`: `decode`, `ready`, `set_max_continuation_bytes`, `set_retain_continuation`, `set_compress_history_enabled` | `encodeSnapshot`. `snapshot.Decoder`: `decode`, `ready`, and the properties `maxContinuationBytes`, `retainContinuation`, `compressHistory` | Second, experimental |
| `snapshot::IncrementalDecoder`: `terminal`, `next`, `source_offset`, `history_rows_primary`, `history_rows_alternate`. `Progress` | The same names. What `next` returns is a plain object, with `kind` `"page"` or `"image"` | Second, experimental |
| `on_progress_report`, `on_program_status`, `on_semantic_prompt`, `on_resize_window`, `on_unknown_sequence`, `on_enquiry`, `on_xtversion` | `onProgressReport`, `onProgramStatus`, `onSemanticPrompt`, `onResizeWindow`, `onUnknownSequence`, `onEnquiry`, `onXtversion` | Second |
| `vt_write_until`, `Boundary`, `WriteStop`. `continuation_buf` | `vtWriteUntil`, `Boundary`, `WriteStop`. `continuation` | Second |
| `compress`, `compression_activity`, `memory_usage`, with their types | `compress`, and the properties `compressionActivity` and `memoryUsage`. The same types | Second |
| `enable_title_report`, `set_terminfo_name`, `set_unknown_max_bytes`, `set_apc_max_bytes`, `enable_xt_checksum_report`, `set_xt_checksum_extension` | Properties: `titleReport`, `terminfoName`, `unknownMaxBytes`, `apcMaxBytes`, `xtChecksumReport`, `xtChecksumExtension`. They can be read too | Second |
| `SizeReport::encode`, `ColorScheme::encode`, `Mode::encode` | `report.encodeSize`, `report.encodeColorScheme`, `report.encodeMode` | Second |
| `Terminal::paste` with `paste::Options` | `terminal.paste(contents, options)` | Second |
| `set_overscan`, `overscan_request`, `overscan`, `RowId` | `renderState.overscan`, `snapshot.overscan`, `row.id` | Second |
| `osc::Parser`: `next_byte`, `end`, `reset`. `CommandType`, `Terminator`. The option `UnknownMaxBytes` | The same names. `unknownMaxBytes` is a property. What `end` returns is a plain object with a `kind`, and the parser is then ready for the next sequence | Second |
| `sgr::Parser`: `set_params`, `next`, `reset`. `Attribute`, `Unknown` | The same names. Attributes are plain objects with a `kind`. The parser can be used in a `for` loop, and has nothing to close | Second |
| `unicode::codepoint_width`, `grapheme_width` | `unicode.codepointWidth`, `graphemeWidth`, which takes a string | Second |
| `Rgb::parse`, `parse_x11_color`, `luminance`, `perceived_luminance`, `contrast`. `X11ColorNames` | `color.parse`, `parseX11Color`, `luminance`, `perceivedLuminance`, `contrast`, `x11ColorNames()`, all functions, because a colour is a plain object here | Second |
| `Palette`: `default`, `parse_palette_entry`, `generate`. `PaletteIndex`, `PaletteMask` | `color.defaultPalette`, `parsePaletteEntry`, `generatePalette`, `PaletteIndex`. A palette is an array, and the mask a list of numbers, `skip` | Second |
| `build_info`: `supports_simd`, `optimize_mode`, `version_string` and the rest. `Feature::is_supported` | `buildInfo`, the same names. `isSupported(feature)` | First |
| `Snapshot::image_placements_generation`. `ImageIterator`: `image_id`, `image_generation`, `layer`, `z`, `viewport_col` and so on. `ImageLayer`, `ImageProtocol` | `snapshot.imagePlacementsGeneration`. `snapshot.imagePlacements`, an array of objects with the same names, in the order to draw them | Second |
| `kitty_graphics()`. `kitty::graphics::Graphics`: `image`, `generation`, `tick_animation` | `kittyGraphics`, then the same names | Second |
| `kitty::graphics::Image`: `id`, `number`, `width`, `height`, `format`, `expected_len`, `generation`, `data` | The same names. `data()` is a copy. `rgba()` is added | Second |
| `kitty::graphics::PlacementIterator`, `set_layer`. `PlacementIteration`: `z`, `rect`, `render_info` and so on | `kittyGraphics.placements(layers)`, an array of objects with the same names | Second |
| `pixel_size`, `grid_size`, `viewport_pos`, `source_rect` | `renderInfo`: `pixelSize`, `gridSize`, `viewport`, `sourceRect` | Second |
| `kitty_image_storage_limit`, `kitty_image_temp_file_dir`, `set_kitty_apc_max_bytes` | `kittyImageStorageLimit`, `kittyImageTempFileDir`, `kittyApcMaxBytes` | Second |
| `is_kitty_image_from_file_allowed` and `allow_kitty_image_from_file`. The same for `shared_mem` | One property: `isKittyImageFromFileAllowed`, `isKittyImageFromSharedMemAllowed` | Second |
| `has_kitty_virtual_placeholder` | `gridRef(point).row.hasKittyVirtualPlaceholder` | Second |
| `sys::PNG_DECODER.install`, `DecodePng`, `DecodedImage`, `RustPngDecoder` | `sys.setPngDecoder(decoder)`, a function, `DecodedImage`, `sys.decodePng` | Second |
| `sys::LOGGER.install`, `Logger`, `Level`, `LogStderr` | `sys.setLogger(logger)`, a function, `LogLevel`, `"stderr"` | Second |
| `snapshot::Decoder::kitty_image_storage_limit`, `IncrementalDecoder::kitty_images_primary`, `kitty_pending_bytes_primary` | The same names | Second, experimental |
| `alloc`, `get_multi` | None. Where they help, they are used inside | Never |

**In the first release, but not used so far (step 3):** `cell_get`, because cells are decoded here from the bits they are packed in. `render_state_set` is used since step 11, for `overscan`.

**In the second release, but not used (step 7):** `selection_gesture_get_multi` and `search_get_multi`, which save nothing here, and `key_event_free`, `mouse_event_free`, and `selection_gesture_event_free`, because one native event of each kind serves the whole process.

**Snapshots (step 8):** `snapshot_decoder_get_multi` would save nothing here. `snapshot_decoder_new` reads from a callback, and would let the history load while its bytes are still arriving. It has to answer at once, so it would block until they do. Here `ready()` needs only the first part, and `next()` all of it.

**Parsers and helpers without a terminal (step 10).** Whatever gives exactly the same answer in JavaScript and is faster there, is JavaScript. One call, with the time for making its arguments:

| | Library, JIT | Here, JIT | Library, AOT | Here, AOT | So |
|---|---:|---:|---:|---:|---|
| `contrast` | 206 ns | 9 ns | 250 ns | 38 ns | JavaScript. `color_contrast` is never bound |
| `luminance` | 69 ns | 5 ns | 87 ns | 17 ns | JavaScript, with 768 numbers that the library gives at the first use. Worked out with `Math.pow`, 80 of the 256 greys and pure colours had another last digit |
| `perceivedLuminance` | 13 ns | 12 ns | 38 ns | 23 ns | JavaScript. `color_perceived_luminance` is never bound |
| `codepointWidth`, ASCII | 6 ns | 7 ns | 32 ns | 7 ns | JavaScript for ASCII |
| `codepointWidth`, the rest | 6 ns | 11 ns | 32 ns | 40 ns | The library. Its tables change with Unicode |

- The first three are the library's to the last bit, for all 16,777,216 colours, and `contrast` for 200,000 pairs. Widths are compared for every code point.
- Everything else calls the library: OSC, SGR, clusters, reading colours, and palettes. Their rules are long, and may change with a version.
- **Never:** `sgr_reset`, because `setParams` reads all the attributes at once, so no memory is left to free. `sgr_attribute_tag`, `sgr_attribute_value`, `sgr_unknown_full`, `sgr_unknown_partial`, and `color_rgb_get`, which read a struct for languages that cannot.
- **Not in the library:** what is in most OSC sequences. It gives the title and the unknown ones, and for the others only which kind they are. A terminal has the rest.

**Images (step 12):**
- `image_get_multi` and `placement_get_multi` are used. They read the 19 values of one placement in 0.08 us instead of 0.11 us, and in 0.14 us instead of 0.82 us ahead of time.
- `render_state_image_iterator_free` and `kitty_graphics_placement_iterator_free` are never called, because one iterator of each kind serves the whole process.
- `ghostty_alloc` was "never" before. The PNG hook cannot work without it.
- **Left out:** the `compression` of an image and the format `"png"`, because the library unpacks everything before it stores it. The `userdata` of the hooks, which a function in JavaScript does not need. `SECURE_RANDOM_SOURCE`: see the callbacks above. `ImageProtocol` as a type, because there is only `"kitty"`, and another one from a later library is skipped.
- **The hooks can be set and changed at any time.** In Rust they cannot change once the library is in use, because they serve all threads. Here each thread has its own.

**Left out of drawing (step 11):**

- `render_state_begin_update` and `render_state_end_update` split an update, so that another thread can write to the terminal during the second half. A terminal here belongs to one JavaScript thread, so there is nobody to let in.
- `render_state_row_set` clears the mark of one row. The marks are kept in JavaScript, and `clean()` clears them together.
- `render_state_row_cells_next` is a call for each cell, which is what `row.data` is there to avoid: 4,800 calls for a full screen, at about 40 ns each ahead of time.
- `render_state_row_get_multi` would read a row's id, cells, and selection with one call. Measured with the id and the cells: 116 instead of 118 us for a frame of 40 rows that scrolled, ahead of time. That is within the noise. The other `get_multi` calls are made less often, or not at all.

**Values of a terminal that are not bound:** The library can be told to accept the glyph protocol, but it has no call to read the glyphs a program sends, so there is nothing to draw.

**Selection gestures (step 11):** everything `Gesture::query` can be asked in Rust is a property here: `clickCount`, `dragged`, `autoscroll`, `behavior`, and `anchor`.

**Left out of the clipboard requests:** `can_remember` and `remember`, with which a program can be allowed for good. The library takes that only while the callback runs, before a person can have answered. `granted` is there since step 11, for reading: it is true when the program reads what a person just pasted. For writing it would always be false. Also left out are the reasons for a no, `ClipboardReadError` and `ClipboardWriteError`: a no is `EPERM`.

**Left out of `snapshot.cursor`:** `passwordInput`. The library only repeats what the program around it has told it, and version 1.1.0 has no call to tell it, so it would always be false.

**Names that differ from libghostty-rs:** `osc.Parser` also has `nextBytes`, for a whole piece at once. `sgr.Parser.setParams` also takes text, `"1;4:3"`, and splits it as a terminal does. `unicode.graphemes` is added: text piece by piece. `IncrementalDecoder` has no `into_terminal`: its `terminal` is yours from the start. `readyLength(bytes)` is added, for where the part that `ready()` needs ends. `Mode` also has `WIN32_INPUT`. `Formatter` has `selection` as a setting. `Key` has the names of `KeyboardEvent.code`: `"KeyA"`, `"ArrowUp"`. `terminal.paste` takes `{ mimes, read }` for several kinds of data, or a string or bytes, which stay plain text for every program. `continuation()` has no buffer to give, so it lost its ending. `report` holds what Rust has as methods of three types that are names or numbers here. `cursorSgrStyle` is `cursor_visual_style` there: it is how the next text will look, and not the cursor. `SemanticPromptEvent` is not `SemanticPrompt`, which is what a row says. `mouseShiftCapture` is added: whether a program wants the mouse even with Shift held. `gridRef(point)` takes `{ space, x, y }` in one object. `scrollViewport` takes `"top"`, `"bottom"`, `{ delta }`, `{ row }`, or `{ deltaPrompt }`.

Snapshots, rows and cells are copies that never change, so they are safe to keep. In Rust a row is valid until the next `update()`.

## Structs

- 17 functions pass or return a struct by value. Two are in the first release (`terminal_scroll_viewport`, `terminal_grid_ref`), 6 in the second, 9 are never bound.
- Structs that start with a `size` field must have it set, so a newer library knows how much it may write.
- The two packed types, the cell (`GhosttyCell`) and the style flags (`GhosttyStyleFlags`), have their bits read at load time.

## Every function

Names without the `ghostty_` prefix. The low-level code is generated for the first two marks. **(H)** passes or returns a struct by value, so it needs the small C helper.

**Terminal: create, feed, resize, settings**

- First: `terminal_new`, `terminal_free`, `terminal_reset`, `terminal_resize`, `terminal_set`, `terminal_vt_write`, `terminal_scroll_viewport` (H), `terminal_get`, `terminal_grid_ref` (H)
- Second: `terminal_grid_ref_track` (H), `terminal_point_from_grid_ref`, `terminal_vt_write_until`, `terminal_continuation_buf`, `terminal_compression_activity`, `terminal_compress`
- Never: `terminal_continuation_write` (H), `terminal_continuation_alloc`, `terminal_get_multi`

**Screen and cells**

- First: `grid_ref_cell`, `grid_ref_row`, `grid_ref_graphemes`, `grid_ref_hyperlink_uri`, `grid_ref_style`, `render_state_new`, `render_state_free`, `render_state_update`, `render_state_clean`, `render_state_get`, `render_state_set`, `render_state_row_iterator_new`, `render_state_row_iterator_free`, `render_state_row_iterator_next`, `render_state_row_iterator_next_dirty`, `render_state_row_get`, `render_state_row_cells_new`, `render_state_row_cells_select`, `render_state_row_cells_get`, `render_state_row_cells_free`, `cell_get`, `row_get`
- Second: `tracked_grid_ref_free`, `tracked_grid_ref_has_value`, `tracked_grid_ref_point`, `tracked_grid_ref_set` (H), `tracked_grid_ref_snapshot`, `render_state_image_iterator_new`, `render_state_image_iterator_next`, `render_state_image_get`, `render_state_image_get_multi`
- Never: `style_default`, `style_is_default`, `render_state_begin_update`, `render_state_end_update`, `render_state_row_set`, `render_state_row_cells_next`, `render_state_get_multi`, `render_state_row_get_multi`, `render_state_row_cells_get_multi`, `cell_get_multi`, `row_get_multi`, `render_state_image_iterator_free`

**Text, VT and HTML export**

- First: `formatter_terminal_new`, `formatter_set`, `formatter_format_buf`, `formatter_free`
- Never: `formatter_get`, `formatter_format` (H), `formatter_format_alloc`

**Selection**

- Second: `selection_gesture_event_new`, `selection_gesture_event_free`, `selection_gesture_event_set`, `selection_gesture_event`, `selection_gesture_new`, `selection_gesture_free`, `selection_gesture_reset`, `selection_gesture_get`, `selection_gesture_get_multi`, `terminal_select_word`, `terminal_select_word_between`, `terminal_select_line`, `terminal_select_all`, `terminal_select_output`, `terminal_selection_adjust`, `terminal_selection_order`, `terminal_selection_ordered`, `terminal_selection_contains` (H), `terminal_selection_equal`

**Search**

- Second: `search_new`, `search_free`, `search_tick`, `search_feed`, `search_run`, `search_select_next`, `search_select_prev`, `search_set`, `search_get`, `search_get_multi`

**Key, mouse, focus and paste input**

- Second: `focus_encode`, `key_encoder_new`, `key_encoder_free`, `key_encoder_set`, `key_encoder_set_from_terminal`, `key_encoder_encode`, `key_event_new`, `key_event_free`, `key_event_set_action`, `key_event_set_key`, `key_event_set_mods`, `key_event_set_consumed_mods`, `key_event_set_composing`, `key_event_set_utf8` (H), `key_event_set_unshifted_codepoint`, `key_event_set_win32` (H), `mouse_encoder_new`, `mouse_encoder_free`, `mouse_encoder_set`, `mouse_encoder_set_from_terminal`, `mouse_encoder_reset`, `mouse_encoder_encode`, `mouse_event_new`, `mouse_event_free`, `mouse_event_set_action`, `mouse_event_set_button`, `mouse_event_clear_button`, `mouse_event_set_mods`, `mouse_event_set_position` (H), `terminal_paste`, `paste_is_safe`, `paste_encode`
- Never: `key_event_get_action`, `key_event_get_key`, `key_event_get_mods`, `key_event_get_consumed_mods`, `key_event_get_composing`, `key_event_get_utf8` (H), `key_event_get_unshifted_codepoint`, `key_event_get_win32` (H), `mouse_event_get_action`, `mouse_event_get_button`, `mouse_event_get_mods`, `mouse_event_get_position` (H)

**Replies: colour scheme, size, modes**

- Second: `color_scheme_report_encode`, `mode_report_encode`, `size_report_encode`

**OSC and SGR parsing**

- Second: `osc_new`, `osc_free`, `osc_reset`, `osc_set`, `osc_next`, `osc_end`, `osc_command_type`, `osc_command_data`, `sgr_new`, `sgr_free`, `sgr_set_params`, `sgr_next`
- Never: `sgr_reset`, `sgr_attribute_tag`, `sgr_attribute_value`, `sgr_unknown_full` (H), `sgr_unknown_partial` (H)

**Snapshot**

- Second: `snapshot_encode_buf`, `snapshot_decoder_new_buf`, `snapshot_decoder_free`, `snapshot_decoder_set`, `snapshot_decoder_ready`, `snapshot_decoder_next`, `snapshot_decoder_decode`, `snapshot_decoder_get`
- Never: `snapshot_encode` (H), `snapshot_encode_alloc`, `snapshot_decoder_new` (H), `snapshot_decoder_get_multi`

**Kitty graphics**

- Second: `kitty_graphics_get`, `kitty_graphics_animation_tick`, `kitty_graphics_image`, `kitty_graphics_image_get`, `kitty_graphics_image_get_multi`, `kitty_graphics_placement_iterator_new`, `kitty_graphics_placement_iterator_set`, `kitty_graphics_placement_next`, `kitty_graphics_placement_get`, `kitty_graphics_placement_get_multi`, `kitty_graphics_placement_rect`, `kitty_graphics_placement_render_info`
- Never: `kitty_graphics_placement_iterator_free`, `kitty_graphics_placement_pixel_size`, `kitty_graphics_placement_grid_size`, `kitty_graphics_placement_viewport_pos`, `kitty_graphics_placement_source_rect`

**Colour and Unicode helpers**

- Second: `color_parse_x11`, `color_parse`, `color_parse_palette_entry`, `color_palette_default`, `color_palette_generate`, `color_luminance`, `color_x11_names`, `color_x11_name_count`, `unicode_codepoint_width`, `unicode_grapheme_width`
- Never: `color_rgb_get`, `color_perceived_luminance`, `color_contrast`

**System hooks**

- Second: `sys_set`, `sys_log_stderr`

**Version and layout manifest**

- First: `build_info`, `version`, `type_json`
- Never: `sized_init`

**Allocator**

- Second: `alloc`
- Never: `free`

**WebAssembly only**

- Never: `wasm_alloc`, `wasm_free`, `wasm_alloc_opaque`, `wasm_free_opaque`, `wasm_take_opaque`
