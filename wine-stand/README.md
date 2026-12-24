# The conformance stand: Wine's tests on any commit

Status: a hand-over of 24 December 2026, kept on `cloud/wine-stand`. It is not meant for `dev` as it
is: the files under `tools/` have a catalog entry and a test each, these have none.

The tool itself is [`tools/run/wine-tests.mjs`](../tools/run/wine-tests.mjs), and for a few tests of
one tree it is enough. What is here runs whole sets: on the engine of any commit, going on after a
stop, everything printed kept, and compared by failing line.

## The test programs

Never committed. `node tools/run/wine-tests.mjs --fetch` and `--x64 --fetch` put them into
`to_install/wine-tests/`. They are a daily build, so what `--fetch` gives next is another one: every
number here is of build `8233e7e4bd1561efabb57705300cf413f03c2f64`. Compare with these baselines on
that build alone, or run the older engine again on the new one, which is what `on-commit.sh` is for.

| file | sha256 |
| --- | --- |
| `winetest.exe` | `b9d0aa8e75d723d4d2502ca9ad519c7676318ad2583558361932dbfb1a00dcf2` |
| `winetest64.exe` | `9ab0a06c9546aea17517888ec5370cfc8047c79906256fb173e03c869e0d2213` |

## Commands

Node 24 or later: on 22 the engine runs and answers differently (it fills shared memory with random
bytes, 24 refuses). Cellar is a checkout of `bottlify/cellar`; `90611c5` for all of these.

```
export CELLAR=../cellar WINETEST=to_install/wine-tests/winetest.exe

# the whole set on a commit, then what is worse than a baseline
wine-stand/on-commit.sh <commit> <out> --jobs 3 --all
node wine-stand/compare.mjs wine-stand/baselines/dev-97b349e1c-i386.jsonl <out>

# a few tests; the same on its parent
wine-stand/on-commit.sh <commit>  <out-a> --jobs 1 kernel32:file,virtual gdi32
wine-stand/on-commit.sh <commit>^ <out-b> --jobs 1 kernel32:file,virtual gdi32
node wine-stand/compare.mjs <out-b> <out-a>

# an engine of before 22 December: the Cellar of its own day
CELLAR_BY_DATE=1 wine-stand/on-commit.sh 12423ba4b <out> --jobs 3 --all

# a run kept as a baseline
node wine-stand/compare.mjs --write <out> wine-stand/baselines/<name>.jsonl

# what draws, in a headless Chromium on SwiftShader; Direct3D 8 and 9 by today's drivers too
node tools/run/wine-tests.mjs --browser --out <dir> d3d8 d3d9 ddraw
node tools/run/wine-tests.mjs --browser --out <dir> --graphics-config '{"driverRules":"current"}' d3d8 d3d9
```

`<out>` can be started again: a test whose file is there is not run. For x86-64 `WINETEST` is
`winetest64.exe`, and `<out>` another folder.

## How long, and in what order

Four processors, three tests at once: i386, 868 tests, 24 minutes; x86-64, 854 tests, about 25. The
browser pass, 69 tests one at a time, about 20 minutes. Most tests take one to six seconds;
`kernel32:process` and `comctl32:misc` about 20, a test that hangs the whole 120.

1. What the change touches, on it and on its parent, one test at a time.
2. The whole i386 set, compared by line with the run before it.
3. Every test that differs, again, on both sides, before it is called a loss.
4. x86-64 the same way, then the browser for what draws.

## What comes and goes by chance

Seen to differ between runs of one engine. A difference in these alone is no news.

| test | what differs |
| --- | --- |
| `ddraw:ddraw7` | in node, 4 runs of 26 stop after `ddraw7.c:16272`, 692 failures seen: it sizes a buffer by how long a draw took, once 64 GiB, and the engine answers `D3D_OK` with a null |
| `user32:menu` | on the Windows piles 3 runs of 7 hang after "msg 117"; else 13941 checks, 320 failures. On dev `97b349e1c` it hung in both runs |
| `shell32:shellole` | four ends: 33 checks, 75 checks, an exception after `:868`, and in 1 run of 26 the node process dies (`bridge: a guest callback must know where the thread's stack is`) |
| `jscript:activex`, `jscript:caller`, `vbscript:caller` | a hang after the closing count; the first two come and go |
| `ntdll:threadpool` | 4 failures; up to 12 on a crowded machine (`threadpool.c:387` to `:526`) |
| `ws2_32:protocol` | 31 to 63 failures, the ports and names of `getservbyname` |
| `user32:input` | 632 to 636 |
| `d3d10core:d3d10core` (node) | 1561 or 1562 |
| `kernel32:sync` | the number of checks, 349000 to 360000; its one failure is constant |
| `kernel32:process` | 92 or 93 seen; at x86-64 a loop at `process.c:1565` until the limit, over a million failures |
| `kernel32:debugger`, `kernel32:pipe`, `mmdevapi:render`, `ntdll:info` | a few checks |
| `services.exe:service` | the pipe's number in how it ended |

`comdlg32:filedlg` and `itemdlg` open real dialogs and wait for a person until the limit.
At x86-64 `ws2_32:afd` `:410` and `:411` failed on the pile and not on dev, one run each: the same
error 996, so probably the same race; not repeated. `ws2_32:afd` `:744` and `:745` are a race, not a regression: 12423ba4b fails them too with today's
`hotThreshold`.

## Baselines

A line a test: how it ended, its checks and failures, and each failing line with how often it failed
and its first message. The first line has the build and the width.

| file | engine |
| --- | --- |
| `20-november-12423ba4b-i386` | the first where a null pointer faults, as on Windows. Before it a test went on over a null, so the counts of 15 November are not to be compared |
| `dev-97b349e1c-i386`, `dev-97b349e1c-x86-64` | dev of 23 December, before any cure of this hunt |
| `windows-pile-4-181b01709-i386`, `-x86-64` | the fourth Windows pile: the newest |
| `dev-97b349e1c-i386-browser`, `-browser-current-rules` | what draws, on SwiftShader. `d3d11` counts 4 there: a child's closing count, its own never came |

Libraries whose program does not start, not in the files. i386, as Windows 7: atl80, atl100, atl110,
d3dcompiler_42, d3dcompiler_46, msvcr70, msvcr100, msvcr110, msvcr120 (runtimes that do not come with
Windows), d3d12, win32u, xaudio2_8 (of a later Windows). x86-64 the same but msvcr70.

## What misled this stand, so that it does not again

- Totals. One line broke, another was cured, and the sum stood still: four regressions were missed so.
- One run. Two "losses" were chance; both sides are run again before a word is said.
- A tree reached through a symbolic link, and a relative `<out>`: the first ends at once with exit 0,
  the second was fixed in `stand.mjs`.
- A baseline a day too early: see 20 November above.
- The first commit a bisect names, where commits between do not start: say the range, not the commit.

## Not done

- `cloud/one-text-width` d3b5a54, asked for by the Windows chief: both widths against 88e3303e2, all of
  user32, gdi32:font, metafile and dc, comctl32, comdlg32, shell32:shlexec, kernel32:locale and
  codepage, msvcrt:printf. Expected the same to the line.
- `ddraw:ddraw7` on the Direct3D session's branch, when it is named, until the large buffer came twice.
- dev since 880795a0b moves the first thread's stack pointer: lines about stacks on the next run of
  dev, for the Windows chief and the coordinator.
- `cloud/view-let-go`: the cure of `virtual.c:1326`; `cloud/avi-type` with `cloud/avi-sample`:
  `avidec.c:133`. Both were sent back to their authors.
