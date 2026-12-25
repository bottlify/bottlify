# The peak of Doom 3's tab as the level opens, WebKitGTK 2.52.6

Put together on 2026-12-25 from looks at three trees, all Doom 3, 512 MB, cold, one executor. It does NOT ADD UP to one tab:
each part says whose it is. The tab at its highest: 1,424 MB (eadda76d7), 1,385 in the look at 92 s (eef5c24fa); 1,312 in play.

| What is over play | MB | From |
| --- | --- | --- |
| wasm's records | 44 to 54 | cb56b6ad2: 88 in play, 132 at 92 s, by all that wasm's classes own |
| the allocator's empty room | 42 | cb56b6ad2: 81 in play, 123 at 92 s |
| JavaScript's part | -23 | cb56b6ad2 |

## 1. Wasm's records, 117 to 132 MB (the machine-code session, 4dfb0a77e, two runs, at 100 s)

- Modules alive: 515 and 513, with 3,683 and 3,632 live regions; 32.5 and 31.4 MB of wasm.
- Replaced and not collected yet: none to see (made and not finalised 32.1 and 31.5 MB beside held 32.5 and 31.4).
- Compiled and not linked yet: not counted; it is part of that same difference, so small.
- SO THE MODULES AT THE PEAK ARE IN USE, not on their way. Within them: functions no region has any more 6.5 and 6.1 MB,
  regions never entered 4.8 and 4.7.
- Who asked (257416404, 131 MB at 96 s): the interpreter's metadata 45.1, the modules' code bytes 47.6, BBQ's stack maps
  10.1, jump tables 3.1, branch hints 3.1, plans 2.6, callees 1.9.
- A module: 63 KB of wasm on the mean and some 250 KB of records, computed across two trees; of them only some 17 KB go by
  the module (10 of records, 7 of thunks), the rest by its code. A function: 4.7 KB of code, as much of metadata.
- When a module goes all of it goes, at the full collection after its last holder: by reading, not weighed by itself.

## 2. The allocator's empty room

| MB | At the climb | In play | From |
| --- | --- | --- | --- |
| pages all empty | 42.2 and 44.2 | 7.1 | 4dfb0a77e, 92 and 230 s |
| the same | 25.5, 29.6, 33.8 | 12.3 | eadda76d7, 80, 90, 100 and 200 s |
| holes among living pieces | 56.8 and 59.3 | 59.5 | 4dfb0a77e |
| the same | 45, 55 (80, 90 s) | 66 | eadda76d7 |

- THE HOLES DO NOT GROW AT THE PEAK, THE EMPTY PAGES DO. Holes by the pieces beside them: 65 to 128 bytes 13.8 MB, up to 32 13.1,
  33 to 64 8.6, 129 to 256 6.5, 513 to 1,024 4.9.
- Who gave them back (4dfb0a77e, WebKit's allocator aside): some 850 MB a second from 80 to 96 s, 99 % of it alive for less
  than a second: OMG compiling the program's wasm 66 %, DFG 15 %, FTL 8 %, the interpreter's generator 4 %, BBQ 2 %. Our
  own code's cells and buffers: under 1 %.
- What the empty pages still hold (eadda76d7, 90 s, 29.6 MB): tables of small numbers 9.5, records full of pointers 8.4,
  other records 6.0, zeros 5.5. Of 570,000 pointers 78 % lead into freed room itself, one into the program's memory.
- NOT modules' bytes, NOT texts, NOT copies of the program's data: no head of a wasm module, 0.1 MB like wasm code, no text, no
  JavaScript values. SO IT IS THE COMPILERS' WORKING MEMORY, let go and not yet given back to the system. Shown by who freed
  and by what is not there; only some 1 MB still names its class, nearly all B3.

## What the cures in hand could take

| Cure | At the peak | How sure |
| --- | --- | --- |
| 3e6001aca, one module a step out of the store | some 14 MB on a WARM start (852 modules fewer at 17 KB), nothing on a cold one | computed |
| guest-cover's gathering of what does not run | up to some 40 MB, if nothing hot is moved for it; some 60 in play | computed |
| for the empty pages | none in hand | |

## Not known

- How much of all this is so in Safari on a Mac or a phone: every figure is WebKitGTK's. How soon an allocator gives empty
  pages back is a matter of its timer, and WebKitGTK is seen to run some timers late.
- Whether fewer or slower OMG compiles at the climb would lower the empty pages, and what it would cost in frames.
