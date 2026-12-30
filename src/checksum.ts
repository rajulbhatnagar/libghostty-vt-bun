/** How a checksum of the screen is made, for `terminal.xtChecksumExtension`. Put several together with `|`. The bits are those of XTCHECKSUM in xterm. */
export const XtChecksumExtension = {
  /** The sum itself, not its negative. */
  NO_NEGATE: 1,
  /** Leaves out bold, underlined, and so on. */
  NO_ATTRIBUTES: 2,
  /** Counts blank cells too. */
  NO_OMIT_BLANKS: 4,
  /** Counts cells that nothing was ever written to as spaces. */
  UNWRITTEN_AS_SPACES: 8,
  /** Counts whole code points, not only 8 bits of each. */
  FULL_CODEPOINTS: 16,
} as const;
