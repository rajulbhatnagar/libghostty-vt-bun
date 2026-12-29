// Records real programs for the tests, into test/recordings/, as asciicast v2 files. `asciinema play` shows them.
// Usage: bun scripts/record.ts [name...]     (needs setsid, bash, git, less, vim, and tmux)
// The recordings are in git. Run this only to change them. Everything runs in an empty folder, with an empty environment.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Terminal } from "../src/index.ts";
import { fail, root } from "./source.ts";

/** What to do next: type something, change the size, or wait for the screen to show something. */
type Step = string | { readonly cols: number; readonly rows: number } | { readonly until: string };
interface Recording {
  readonly command: string[];
  readonly steps: readonly Step[];
}

const home = realpathSync(mkdtempSync(join(tmpdir(), "record-")));
const environment = {
  HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin", TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "C.UTF-8", LC_ALL: "C.UTF-8",
  PS1: "\\[\\e[1;32m\\]demo\\[\\e[0m\\]:\\[\\e[1;34m\\]\\W\\[\\e[0m\\]\\$ ", TMUX_TMPDIR: home, LESS: "-R", GIT_CONFIG_NOSYSTEM: "1",
};

function prepare(): void {
  const project = join(home, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Demo\n\temail = demo@example.com\n[color]\n\tui = always\n[init]\n\tdefaultBranch = main\n");
  writeFileSync(join(home, ".vimrc"), "syntax on\nset nocompatible number cursorline laststatus=2 ruler showcmd incsearch hlsearch termguicolors noswapfile viminfo=\ncolorscheme desert\n");
  writeFileSync(join(home, ".tmux.conf"), [
    "set -g default-command 'exec bash --norc --noprofile'", "set -g default-terminal screen-256color", "set -g status-right '#[bg=colour202] right #[default]'",
    "set -g status-left '#[fg=black,bg=#40c080,bold] demo #[default] '", "set -g status-bg colour17", "set -g status-fg white", "set -g allow-rename off", "set -g automatic-rename off", "",
  ].join("\n"));
  const words = "the quick brown fox jumps over the lazy dog \u4f60\u597d\u4e16\u754c caf\u00e9 na\u0131\u0308ve \u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u2502\u2500\u253c".split(" ");
  const line = (i: number): string => `${String(i).padStart(3)} ${Array.from({ length: 4 + ((i * 7) % 23) }, (_, n) => words[(i * 3 + n * 5) % words.length]).join(" ")}`;
  writeFileSync(join(project, "notes.txt"), Array.from({ length: 120 }, (_, i) => line(i + 1)).join("\n") + "\n");
  writeFileSync(join(project, "src", "main.c"), `#include <stdio.h>\n\n/* Counts. TODO: explain why. */\nstatic int total = 0x2A;\n\nint main(int argc, char **argv) {\n\tfor (int i = 0; i < argc; i++) {\n\t\tprintf("%d: %s\\n", i, argv[i]); // \u4f60\u597d\n\t\ttotal += i;\n\t}\n\treturn total > 100 ? 1 : 0;\n}\n`);
  writeFileSync(join(project, "colors.sh"), [
    'for i in 0 1 2 3 4 5 6 7; do printf "\\e[3${i}m%s \\e[9${i}m%s\\e[0m \\e[4${i}m  \\e[0m" "dim$i" "bright$i"; done; echo',
    'for i in 1 2 3 4 5 7 9 53; do printf "\\e[${i}mstyle$i\\e[0m "; done; echo',
    'for i in 1 2 3 4 5; do printf "\\e[4:${i}m\\e[58;5;$((i * 40))munder$i\\e[0m "; done; echo',
    'i=0; while [ $i -lt 60 ]; do printf "\\e[48;2;$((i * 4));80;$((250 - i * 4))m "; i=$((i + 1)); done; printf "\\e[0m\\n"',
    'printf "\\e]8;;https://example.com/a\\aa link\\e]8;;\\a and \\e]2;a title\\atext\\n"', "",
  ].join("\n"));
  for (const command of [["git", "init", "-q"], ["git", "add", "."], ["git", "commit", "-qm", "Start"]]) {
    // Not `run`, which adds this process's environment: a GIT_AUTHOR_NAME or GIT_DIR there would end up in the recording.
    const env = { ...environment, GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z" };
    const { success, exitCode } = Bun.spawnSync(command, { cwd: project, env, stdout: "ignore", stderr: "inherit" });
    if (!success) fail(`${command.join(" ")} failed with code ${exitCode}`);
  }
}

const shell = ["bash", "--norc", "--noprofile"];
const recordings: Record<string, Recording> = {
  shell: {
    command: shell,
    steps: [
      { until: "$" }, "ls --color=always\r", "sh colors.sh\r", { until: "and text" }, "git log --stat | cat\r", { until: "changed" },
      "echo a line that is certainly longer than eighty columns, so that it wraps onto the next row of the screen\r",
      "cat notes.txt\r", { until: "120 " }, { cols: 60, rows: 20 }, "echo narrow\r", "history | tail -2 \x7f\x7f\x1b[D\x1b[D\x1b[3~\x15", "printf '\\ttab\\n'\r", { cols: 100, rows: 30 }, "echo wide\r", { until: "\nwide" },
    ],
  },
  less: {
    command: ["less", "-N", "notes.txt"],
    steps: [{ until: "notes.txt" }, " ", " ", "b", "/caf\u00e9\r", "n", "n", "50g", { cols: 50, rows: 16 }, "\x0c", "G", { until: "(END)" }, "y", "y", "g", { cols: 90, rows: 28 }, "R"],
  },
  vim: {
    command: ["vim", "src/main.c"],
    steps: [
      { until: "main.c" }, "/total\r", "n", "o\ttotal *= 2; // \u4e16\u754c \u{1F600}\x1b", "Vjj", "\x1b", ":split notes.txt\r", { until: "notes.txt" }, "\x06", "\x06", "50G", "zz",
      { cols: 100, rows: 32 }, ":vsplit\r", "\x17l", "dd", "u", ":set nowrap\r", "20l", { cols: 70, rows: 20 }, ":%s/fox/cat/g\r", { until: "substitutions" }, "ggVG",
    ],
  },
  tmux: {
    command: ["tmux", "-L", "record", "new-session", "-s", "demo"],
    steps: [
      { until: "right" }, "sh colors.sh\r", { until: "and text" }, "\x02%", { until: "$" }, "PS1='$ '\r", "git diff --color=always --no-index notes.txt src/main.c | head -40\r", "\x02\"", "vim -n src/main.c\r", { until: "argc" },
      "\x02o", "less notes.txt\r", { until: "quick" }, { cols: 110, rows: 34 }, " ", "\x02[", "\x15", "q", "\x02c", { until: "1:bash" }, "ls --color=always\r", "\x02p", "\x02t",
    ],
  },
};

async function record(name: string, { command, steps }: Recording): Promise<void> {
  const cols = 80, rows = 24, started = performance.now(), decoder = new TextDecoder();
  const events: string[] = [];
  let last = started;
  const add = (kind: "o" | "r", data: string): void => {
    if (data !== "") events.push(JSON.stringify([Math.round(performance.now() - started) / 1000, kind, data]));
  };
  using screen = new Terminal(cols, rows); // Answers the questions that programs ask, and shows when to go on.
  await using terminal = new Bun.Terminal({
    cols, rows, name: environment.TERM,
    data: (_, data) => { last = performance.now(); add("o", decoder.decode(data, { stream: true })); screen.vtWrite(data); },
  });
  screen.onPtyWrite((_, data) => { terminal.write(data); });
  const child = Bun.spawn(["setsid", "-c", ...command], { cwd: join(home, "project"), env: environment, terminal });
  /** Until nothing has been printed for a while. */
  const quiet = async (): Promise<void> => { do await Bun.sleep(50); while (performance.now() - last < 250); };
  try {
    for (const step of steps) {
      if (typeof step === "string") terminal.write(step);
      else if ("until" in step) {
        for (const end = performance.now() + 10_000; !screen.text().includes(step.until); await Bun.sleep(20)) {
          if (performance.now() > end) throw new Error(`${name} never showed ${JSON.stringify(step.until)}:\n${screen.text()}`);
        }
      } else {
        screen.resize(step.cols, step.rows);
        add("r", `${step.cols}x${step.rows}`);
        terminal.resize(step.cols, step.rows);
      }
      last = performance.now();
      await quiet();
    }
  } finally {
    if (name === "tmux") Bun.spawnSync(["tmux", "-L", "record", "kill-server"], { env: environment });
    child.kill("SIGKILL");
    await child.exited;
  }
  const header = JSON.stringify({ version: 2, width: cols, height: rows, env: { TERM: environment.TERM } });
  const file = join(root, "test", "recordings", `${name}.cast`);
  writeFileSync(file, [header, ...events, ""].join("\n"));
  console.log(`${file}: ${events.length} events\n${screen.text()}\n`);
}

try {
  prepare();
  const names = process.argv.slice(2);
  for (const [name, recording] of Object.entries(recordings)) if (names.length === 0 || names.includes(name)) await record(name, recording);
} finally {
  rmSync(home, { recursive: true, force: true });
}
