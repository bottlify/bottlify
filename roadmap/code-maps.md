# Regions by a map of the image's functions

Status: written, both rules off by default (`functionStarts`, `functionStops`), 2026-12-24. Judged
on our own programs alone; the games decide whether they go on. How it works is in
[cork in the engine](../docs/architecture/cork.md); this page is why it is so, what was measured
and what is open. It takes the place of the prototype's plan and its product plan.

**The question.** A region begins where hot code was met, often in the middle of a function, so
one function is translated several times over. Guest code held over distinct, in the runs that
began this: Crysis 2.14 and 1.76 (two executors), CoD4 1.53 to 1.71, SQLite 1.87, Lua 1.63.

## What was chosen, and why

- **A hint.** A map says what to form together, never what to leave out. Wrong or missing, it costs
  time and no answer; the gate runs a spoiled one (`by-function.test.js`).
- **Scanned from the file, not from the process**: the answer is the same wherever the image loads,
  and no frame of it is filled for a scan.
- **What an instruction reads is no function.** At 32 bits a switch's tables lie in the code and
  relocations point at them: SQLite had 41 starts that did not decode, 6 without them. Confirming a
  start by decoding from it was not taken: of 28 such starts in an x64 library 26 were real.
- **A start only data names waits until it has run.** In 32-bit libraries nearly all are such
  (SQLite 3664 of 3787). On our x87 programs the start had run each time its function was asked for.
- **A bit for 64 KiB, not a page, and set as the program is let write there.** The path that drops
  translations sees no unpacker, which writes before any code there is translated.
- **A function on the x87 stack, at an empty one alone.** Formed at the top hot code happened to
  have, it was held once for each depth (`entities`: 207 KB in 44 regions, in the prototype). One
  not on it is the same code at every depth and is formed from its start at any.
- **One scan a process by a word of the image's slot**, not Cellar's `claim`: that asks an identity
  of every reader of the run's cache.

## Measured

The product, `stretch-play.mjs --image`, 40 M instructions recorded of our own programs, Node
24.24, one play an arm (counts repeat). Wasm held, KB, and transfers through the entry hash by the
thousand instructions:

| | none | starts | stops | both |
| --- | ---: | ---: | ---: | ---: |
| `spread`, x87 | 2022, 3.49 | 1953, 1.55 | 1842, 4.87 | 1789, 2.70 |
| `spread`, x64 | 2244, 3.28 | 2165, 1.40 | 1998, 4.72 | 1946, 2.66 |
| `containers`, x87 | 213, 0.18 | 197, 0.24 | 213, 0.18 | 197, 0.24 |
| `containers`, x64 | 227, 0.16 | 192, 0.27 | 227, 0.16 | 192, 0.26 |
| `entities`, x87 | 550, 0.96 | 550, 0.96 | 530, 1.80 | 530, 1.80 |

A scan: SQLite, 1.6 MB of code, 0.3 to 0.6 s and a map of 277 KB; a library of 19 MB of code 2 s,
853 KB, 44 MB of the run's pages on the way.

The prototype on games, NVIDIA L4, both rules, every executor and translator scanning for itself.
A B B A for Crysis; by the session that runs the games:

| | without | with |
| --- | --- | --- |
| Crysis, frames a second | 5.82, 5.76 | 6.67, 6.70 |
| Crysis, the tab, MB | 3726, 3690 | 3045, 3167 |
| Crysis, live wasm, MB | 410, 408 | 273, 257 |

Doom 3: live wasm 9 % less, frames within the runs' spread, the level 1 to 2 s later. CoD4: the
level 5 s later in 3 of 3, the tab 7 % larger before it. The scans were most of the price: some
4 s an executor and 4 to 6 s a translator in Crysis; the product scans once a process.

**Invalidated**: the prototype's figures of 2026-12-22 for "loops whole" and "cut anywhere" on
SQLite, Lua and CoreMark. Its scan took a block that only returns for one of the loop before it.
They are not to be cited.

What else a scan could tell, in the prototype: how deep a function takes the stack is bounded in
97.5 to 99.7 % of the functions of four images. Nothing uses it.

## Stops at a short tail

`entities` has twice the transfers for 20 KB of wasm. Six functions make them, 5 to 7 thousand
each: a tail of 132 bytes was formed first, and the function, called in a hot loop, now goes to
it at every call. `functionStopBytes` lets a region stop only where it leaves so many bytes to
others. Both rules, by that setting:

| | 0 | 96 | 160 |
| --- | ---: | ---: | ---: |
| `spread`, x87 | 1789, 2.70 | 1953, 1.55 | 1953, 1.55 |
| `spread`, x64 | 1946, 2.66 | 2165, 1.40 | 2165, 1.40 |
| `entities`, x87 | 530, 1.80 | 533, 1.80 | 550, 0.96 |

Every stop on our programs leaves less than 160 bytes, so they cannot choose a value: at 160
nothing of the rule is left. `spread`'s tails are entered some 60 times each (from the totals) and `entities`' 7000,
so heat would part them, but as a region is formed first its code has only begun to be hot. The
games' functions are larger; the value is theirs to give, and 0 stands until then.

## Open

- Whether the rules pay on games in speed, with one scan a process; and `functionStopBytes` there.
- Hot code at another depth in a function on the x87 stack stays as it was formed without a map:
  all 128 such blocks of `entities` and all 4 of `containers` lie in one. Its start formed at an
  empty stack instead did not pay ([negative-results.md](negative-results.md)); games may differ.
- What a second start gains: its map is there from the first region. What the first formed before it
  is kept as a run without the rules keeps it, and is not taken (24 seeded programs: 1243 KB held
  by a second start that took it, 1049 now, 1062 with the map there from the first).
- What the scans of a game's many libraries cost at its start, and whether 16 regions is the right
  mark of one worth a scan.
- Whether forming 6 to 8 callees in pays at a call with no main callee (Lua's calls of C functions).
