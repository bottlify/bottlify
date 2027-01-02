# How cork works

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "basis", "nodeSpacing": 28, "rankSpacing": 40, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "clusterBkg": "#F3F5F6", "clusterBorder": "#9AA6AC", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart LR
  subgraph main["Main thread"]
    I["Interpreter<br/>runs new code,<br/>counts jumps"]
    R["Region<br/>a loop or a function<br/>with its small callees"]
    S[("Saved translations<br/>OPFS")]
    T["Translated code<br/>WebAssembly functions"]
  end
  subgraph worker["Translation worker"]
    W["x86 to WebAssembly"]
    C["Compile"]
  end
  I -->|"hot address"| R
  R -->|"saved before"| S
  R -->|"new"| W --> C
  C -->|"module"| T
  C -.->|"save"| S
  S --> T
  T -->|"untranslated target"| I
```

1. **Interpreter.** New code runs in the interpreter, which also counts how many times the program
   jumps to each address. An address jumped to often enough (twice in Bottlify, 50 times on cork's
   own machine) becomes a candidate for translation.
2. **Region.** From the candidate cork gathers every block reachable by ordinary jumps (up to 128
   blocks or 8 KiB of code) and builds in the small functions they call. Code a region
   translated before is not translated again where that costs no loop a jump between regions:
   a small function already translated is called rather than built in, unless the call is on a
   loop of the new region, and a loop translated before the function around it is entered
   there rather than copied.

   The entry function can use another 128 blocks and 8 KiB. Predicted calls can bring the
   total to 640 blocks and 24 KiB. [Formation](../../modules/cork/src/region.js) reserves
   block slots only for code it takes in, including whole callees of up to 16 blocks each.
   It visits switch cases in table order. Cases that do not fit return to the runtime.
   Whether it keeps decoded instructions or just their locations and marks, formation
   stops at 24,576 instructions. If a helper expansion would cross that limit, the region
   ends before the call.
   In Bottlify the translator forms the region itself, on its own thread, from the program's
   memory; the thread that runs the program only tells it the entry.
3. **Translation.** Each batch makes one WebAssembly module, by the translator in Rust
   ([`emit-rust/`](../../modules/cork/src/emit-rust/)), itself WebAssembly. By default the translator takes
   32 candidates or a quarter of the queue, whichever is larger, up to 256. When fewer than
   64 remain, it takes them together to save a round trip and a second module.
4. **Running.** Translated regions call each other directly. They leave only when there is no
   other way:

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "basis", "nodeSpacing": 22, "rankSpacing": 50, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart LR
  R["Translated region"] -->|"jump or call to a translated address"| N["Next region,<br/>no stop between"]
  R -->|"jump to an untranslated address"| I["Interpreter"]
  R -->|"int n, out to the trap port"| H["Host<br/>(Windows, in Bottlify)"]
  R -->|"time slice used up"| P["Scheduler,<br/>another thread"]
  R -->|"write into code"| D["Translation dropped,<br/>made again"]
  R -->|"fault"| F["Host, with the exact<br/>address and registers"]
```

5. **The next run.** A run by the Rust translator keeps no translations and makes them again
   (A363). Where a store is given, they are kept in OPFS, and the second run of the same program
   loads what the first one translated. A region is kept under its entry,
   the x87 stack top it is entered at (any top when it has no x87 code) and the translator's modes;
   a version of other bytes at the same entry - code the program patches as it runs - is kept beside
   it under its bytes' hash, so each version is found. A block reached first in another order is
   taken as the stored region that holds it.

A translator takes one batch at a time. Its [record](../../modules/cork/src/runtime/batch-record.js)
uses the worker's shared workspace before and after emission. The worker reads the request
before taking any tables. The executor copies the answer out before sending another batch.
The message itself is the batch's number: whatever lies in the run's memory is told by its place
there. Only what is no number goes beside it - a reason, a store's name, bytes of an array's own -
and the numbers that did not fit, in the same order.
An answer has a [row](../../modules/cork/src/runtime/batch-rows.js) a region, laid out as a stored
record's [words](../../modules/cork/src/runtime/record-words.js): publishing, a relink and the
store read rows and records by the same functions, and make no object of a region on the way.
The compiled module travels by handle. Its bytes, and the functions the worker hands over to
keep, are written once into ranges of the run's memory that the executor lends the batch
([`batch-rooms.js`](../../modules/cork/src/runtime/batch-rooms.js)): compiled, hashed and given
its record's header there, stored from there, and the ranges given back when the store has read
them. A module made on the executor's own thread lies in such a range too. A batch is lent only
pages free at that moment, an eighth of them at most, in as many as eight runs: none is asked of
the program's frames or the cache, and none is waited for. What does not fit, and every batch
where no page is to spare, the engine does not compile from shared memory or the store keeps the
arrays it is put (it does not say `lent`), goes into arrays of its own, each handed over once.
The Rust emitter makes a module nowhere but in the run's memory, so there one stretch is needed:
the longest free, else 512 KiB the translator keeps. Where neither is, the run is asked for it and
looked at again each 10 ms, the program going on; the thread stands for it only after an ask the
run did not take in 30 ms or did not meet in a second.

A pool loan has a word for the current job. A runtime’s own worker keeps that word
after its tables and reports progress at job boundaries on a clock. A silent worker loses its batch after the timeout and two event loop turns.
Recall lets the last batch finish. A cancelled worker's workspace and its batch's ranges stay
reserved while it could still write to them.

A relink takes a region's function out of its stored batch's module without forming the region
again. The worker and the inline translator check the region's record: its bytes' hash, what
forming was told (predictions, stops, switch bases), its variant and the options it was emitted
under. A mismatch sends the job through forming and emitting. The executor still checks for writes
before publication.

The persistent [region record](../../modules/cork/src/runtime/cache.js) keeps its
[summary](../../modules/cork/src/runtime/summary.js) as words, written once from the region's
blocks. A relink passes them through, a later run reads what it needs of them where they lie, and
publication copies the parts a running region shares with them. What the runtime asks of a
running region all the time - its blocks, labels and pages - lies in
[one run of words](../../modules/cork/src/runtime/region-facts.js) from publication until the region
is taken out.

A process's code lies in one 4 GiB block, or in two: a 64-bit image that may not be moved from past
4 GiB has the block it lies in, and the one below 4 GiB, where the libraries that can be moved and
what a program makes as it runs lie, has a runtime of its own on every executor. The record the
executors share ([`shared-code.js`](../../modules/cork/src/runtime/shared-code.js)) is of one block's
pages, so there is one for each. Code in neither is interpreted for good: the report says how much
ran, and the journal once it is a million instructions.

Each executor's entry hash maps a block address and x87 top to a function table cell
and a label in that function. Addresses 0 and 0xffffffff mark empty and removed slots,
so only the host's rows hold entries at those addresses. Each region record owns its cell,
even when two tops use the same stored function. A relink installs the new function and
moves the entries before releasing the old cell. A write that changes the code removes
the entries, including any shortcut for an empty function, before the cell can be reused.
A block of 8 KB of code has 1024 slots of its own, three pages, so the hash takes memory by the
code a program met; a search that has looked at 16 slots goes on a block further each time, so a
block with more entries than slots makes none long ([`entries.js`](../../modules/cork/src/runtime/entries.js)).

For a diagnostic run, pass `--cork-config '{"checkTransfers":true}'` to the game runner.
Each executor reports counts by path under `transfer checks` and the first eight disagreements
under `transfer mismatch`. A linked call, a tail call, an empty
return and a predicted callee all check before taking the shortcut. This can be slow.
With the setting off the emitter adds no import or instructions. Checked translations have
separate cache keys. For a count before and after a run, read the number from
`runtime.counters().transferChecks.checked` each time. The runtime reuses that record.

In `transferChecks.first`, add `codeBase` to `caller` and `eip` for the guest addresses.
Compare the selected `slot` with `full` (a fresh probe for that top), `cell` (the function
actually in the table) and `expected` (the live entry). A null probe means a miss. A predicted
callee can have several copies in its caller. The checker matches each private label to its
guest address without adding an entry to the hash. It probes with the live x87 top, including
a reset by MMX that the region has yet to write to memory.
`pages.changed` compares the region's current bytes to its published hash. `pages.moved` means
a page generation advanced. Either is evidence for `pages.written`. A write beside live code
may advance the generation without changing the region. A store of identical bytes that
the runtime never saw leaves no evidence.

When a relink moves the last running region of a module to a different store key, the
compiled cache lets the old module go as soon as its last user releases it. Other runtimes
can finish using the old code without waiting for the replacement.

All of the program's memory is one `WebAssembly.Memory`. In Bottlify the program's address `a` is
at offset `a` in it, and cork's own state lies in the program's first 64 KiB, which a Windows
program never maps:

```
0x00000   the program's first page: closed, so a read through a null pointer faults
0x01000   registers and cork's own state, then the wasm interpreter's data, to 0x05000;
          a store of the program's there faults
0x05000   the program's memory from here on (1 GiB in Bottlify)
  end     cork's tables: one byte of flags for every 4 KiB page (closed, holds translated code,
          watched for writes, ...), where code lies in each page, the entry hash
  past    with several executors, each other executor's state and entry hash; the
          page flags and the other tables stay the first's, one for all of them
```

Memory addressed from its start is shorter machine code: on ARM a load of the program's memory
is one instruction, where an offset of 64 KiB took two more. A program that may use its first
64 KiB gets cork's own default instead: its address `a` at `0x10000 + a`, the state below it.
Where the program's addresses go through a frame table to a RAM (Bottlify's default for a
32-bit program), its state page lies past the RAM before its tables (`ownLayout`'s `stateAt`),
its own range, and nothing of cork's lies in the program's space. A run puts that range wherever
its memory has room, so a translation is made for the range at 0 (`placedLayout`): each address
in it is an offset from where the range lies. A region function takes that place as its last
parameter (`Width.range`, in place of carrying ebx), so it stays in a
register across calls and transfers; what has no such parameter reads the module's first global
(`RANGE_IMPORT`). The bytes, the key they are stored under and the compiled code
are the same in every run and every process: a module is compiled from the store's bytes where
they lie and shared by processes whose ranges lie apart. The benchmark programs' regions are 8 %
smaller than with each address a five-byte constant moved as the module was loaded, which copied
the module at every compile; an access in the range costs an add the constant did not.

## Functions cork knows by their bytes

A compiler links the same functions into every program it builds: its own helpers (`_ftol2` and
`_ftol2_sse`, the latter formed as `cvttsd2si` while the runtime's SSE2 flag is set, the
32-bit quadword arithmetic `_allmul`, `_alldiv`, `_aulldiv`, `_allrem`, `_aullrem`, `_aulldvrm`,
the quadword shifts, `__chkstk` and `__security_check_cookie`, 32-bit and x86-64), and the C
runtime's `memcpy`, `memmove`,
`memset`, `strlen`, `memcmp`, `strcmp`, `memchr`, `strchr`, `sqrt`, `floor` and `ceil` in a program
linked with the runtime statically, and Visual C++ 7.1's to 10's x87 transcendentals `_CIsin`, `_CIcos`,
`_CItan`, `_CIatan`, `_CIasin`, `_CIacos`, `_CIlog`, `_CIlog10`, `_CIexp` and `_CIpow`. cork keeps a dictionary of them (`modules/cork/src/crt-dictionary.js`,
`helpers.js`), each a signature of its code: the bytes reachable from its entry, with the bytes
that differ where it is linked (relocated addresses, RIP-relative offsets, calls out of it)
left out. A direct call whose target matches is not made, nor a call through an import slot to
one in a runtime the program loads as a library, nor a direct call to that import's thunk
(`jmp [slot]`, as a compiler links a call to an import it was not told is one), while the slot
still holds it (not for code past 4 GiB):
it is formed as what the function does, a copy as one `memory.copy`, a fill as one `memory.fill`, a string's length as a loop over
its bytes, a comparison or a search as a loop over the bytes to the first that decides it, a
square root as the x87's at the precision the control word says (as the runtime
takes it), `floor` and `ceil` as SSE4.1's exact rounding, a quadword multiply or divide as wasm's
own, a transcendental as the host's own function for it rather than the runtime's SSE2 code,
within a unit in the last place of its result. The result lands
where the function leaves it and no other register changes.

Where the operation cannot be done whole in place, the call is made as it was and the function's
own code runs: a span that reaches a closed page or translated code itself, an address past
4 GiB, a `sqrt` of a negative number or a NaN (which sets `errno`), a `floor` or `ceil` of an
infinity or a NaN, a transcendental's argument outside its domain or where its result would
overflow or underflow (where the runtime sets `errno`), a divide by zero, a stack that `__chkstk` would probe into a closed page or (x86-64) grow past
the thread's limit. A copy
or fill into a page that only holds code elsewhere, or is watched for writes, is made in place, the
watched page marked written as a store marks it. A 64-bit space forms them where every pointer
lies below 4 GiB, through its frames, and none for code past 4 GiB (a 64-bit image at
0x140000000).

The dictionary holds Microsoft's runtimes from Visual C++ 7.1 to 14 (2015 to 2022), 32-bit and
x86-64; Visual C++ 9's (2008) is checked against it too. `tools/generators/crt-dictionary.mjs` reads a
signature out of a runtime's DLL, looks it up in other
images (`--find`), and runs the DLL's own function against its operation on seeded arguments
(`--verify`). An entry goes in only once `--verify` finds no difference on any of the function's
paths. A stub too short for its bytes to tell it apart, `__security_check_cookie`'s compare
of an argument with a global and return, is known by its shape instead: those bytes are that
test whatever global and report they name, and only the test is formed, the report left to the
call. Functions that share one entry stub, as the `_CI*` ones do, are told apart by a second
signature: of the code the stub's jump leads to. The `helpers` setting turns the dictionary off.
Bottlify's own C runtime (which stands in for `msvcrt.dll` and `MSVCR80.dll`) has its `memmove`,
`memset`, `strlen`, `strcmp`, `memcmp` and `strchr` compiled to x86 and x86-64 as guest code; the
app hands their bytes to cork (`helpersAlso`), so a program's call to them is formed the same way.
