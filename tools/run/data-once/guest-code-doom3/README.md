# What Doom 3's translated code spends, standing at the start of demo_mc_underground

A measurement, no change to the translator. 2026-12-26, tree bd1846eecb with Cellar f466fa2.

Conditions: 801 M guest instructions, 90 frames, 8.9 M a frame, recorded with `game.mjs --stretch
--stretch-after 75 --stretch-millions 800 --stretch-proof 2000 --memory 512 --fake-gpu`, one core,
headless Chrome (record 60a890378cfb, bundle dc0338c9a343; all 2,335 crossings met as recorded). Counted
by `pe-count.mjs --stretch` under qemu 8.2.2, node 24.24.0, on x86-64 (Xeon 2.10 GHz). The figures
are of the stretch past its start; one count an arm: the unchanged arm run twice gave the same to
the last digit, but how far a change of layout alone moves it was not measured. The emitter is the
JavaScript one, whose modules the Rust one's equal byte for byte by the tree's own gates (not run
here). **Machine instructions, not milliseconds, and x86-64, not the Mac's arm64.**

## The whole

**5.12 machine instructions a guest instruction** in translated code.

| Whose code | of guest instructions | of machine instructions |
| --- | ---: | ---: |
| Doom3.exe | not summed | 72 % |
| gamex86.dll | not summed | 10 % |
| our own guest routines for OpenGL | 20.6 % | 17 % |

What Doom3.exe's machine instructions are for: guest memory 12.5 %, arithmetic 15.5, vectors and
floats 6.7. Beside the work: **stack slots 18.4 %** (what V8 spills), compares and branches 13.6 (the
program's own among them), registers moved 8.0, state block 7.5, looks before an access 7.5 (run's
end 4.8, page flags 2.7), address 2.1, state parked 1.8, other 6.4.

By the thousand guest instructions: 12.3 calls, 8.1 of them out of the region, 4.6 indirect; 2.2
transfers through the entry hash.

## The functions with most instructions

| Function (offset in the exe) | share | x87 | with memory |
| --- | ---: | ---: | ---: |
| ours: glProgramEnvParameter4fvARB | 6.8 % | 0 | |
| bb9a0 | 4.7 | 81 % | 52 % |
| d1480 | 3.1 | 0 | 55 |
| ours: at 3c63e20, 2,331 calls a frame | 2.8 | 0 | |
| 200f60 | 2.7 | 26 | 54 |
| 99950 | 2.5 | 44 | 42 |
| be0e0 | 2.4 | 14 | 52 |
| bb850 | 2.3 | 61 | 44 |
| 745b0 | 1.7 | 0 | 43 |
| 235260 | 1.7 | 49 | 50 |
| 6f810 | 1.6 | 0 | 44 |
| 2601e0 | 1.3 | 37 | 81 |
| 237e80 | 1.2 | 42 | 55 |
| b8880 | 1.2 | 0 | 48 |
| bde20 | 1.2 | 17 | 45 |
| bb760 | 1.2 | 90 | 78 |
| 250f50 (82 % SSE) | 1.1 | 0 | 50 |
| 1410 | 0.9 | 20 | 48 |
| a4870 | 0.9 | 0 | 37 |
| 75080 | 0.9 | 0 | 76 |

Flat: the first twenty places of the exe hold a third of it. **x87 is not where it goes**: bb9a0 takes some
1.5 machine instructions a guest one, 47 % of them the float work itself. Short integer blocks with
calls are the dear ones.

## Turned off whole

| Arm | machine instructions a guest one | against 5.1227 |
| --- | ---: | ---: |
| `checkReads: false` | 5.1227 | 0: no read is tested here |
| `callTargets: false` | 5.1265 | +0.1 % |
| `x87Shapes: false` | 5.1912 | +1.3 % |
| `leafCalls: false` | 5.4416 | +6.2 % |
| `looseStacks: false` | 5.5054 | +7.5 % |
| `formDepth: 2`, `3` | 5.0518, 5.0481 | -1.4, -1.5 % |
| **`translateOnce: false`** | **4.8536** | **-5.3 %** |
| the same with `formDepth: 2`, `3` | 4.8574, 4.8258 | -5.2, -5.8 % |

`translateOnce: false` takes transfers through the hash from 2.22 to 0.99 a thousand, and wasm held
from 13.4 to 15.6 MB (+17 %). **It is no switch to turn**: on our own programs, window 1200-1300 M,

| | x87 | x64 |
| --- | ---: | ---: |
| vm | 5.56, 5.56 | 6.40, 6.24 |
| entities | 5.49, **7.77** | 6.36, 6.23 |
| containers | 2.39, 2.36 | 3.20, 3.20 |
| spread | 4.28, **5.11** | 5.28, **6.12** |
| lz | 2.92, 2.92 | 3.46, 3.46 |

(as it is, off). Part of the loss may be code V8 had not optimised yet in that window; not parted.

## Where 12 to 15 % could come from

1. **Our OpenGL routines**, for every OpenGL program, no change of the translator. 26,468 calls a
   frame. The ten instructions each begins with are 3.0 % of all; one word that says "take the call"
   would do for most of them. glProgramEnvParameter4fvARB is called 10,012 times a frame, 60
   instructions each, and 91 % of the calls set what is set already. All of it is 17 % of the machine
   instructions, which bounds the gain; a guess is a third of that, 5 to 6 %.
2. **The rule of `translateOnce`**: 5.3 % here is what it costs, by cutting a region where control
   then goes through the hash. To find: which cuts, and a rule that spares them and keeps `spread` and
   `entities`.
3. **Spills**, the largest single thing beside the work, 18 %. V8 for arm64 has twice the registers, so the Mac's
   share is likely less: to be counted with `--arm64` before anything is built on it.

Not measured: arm64, Safari's engine, milliseconds, Direct3D programs, `functionStarts`.
`functions.mjs` (from the tree's root, `OUT` a folder with `pk/` the two images and `st/`) makes the table.
