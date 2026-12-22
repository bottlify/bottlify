# Skeleton scan (prototype, not to be merged)

What a pass at load can know of an image before it runs: where its functions and blocks start
and its jump tables. It makes no code. Its answer is a hint about what to translate together,
never a reason to leave anything out.

    node tools/prototype/skeleton-scan/scan.mjs image.exe

Starts come from the entry point, `.pdata` (x64), exports, direct calls, and then the code
addresses that relocations name; an image without relocations has its data sections scanned for
addresses of code instead. An address inside a block already found is not taken for a start.

One line an image:

- `code`: bytes of the executable sections; `instructions`: decoded in the pass;
  `relocations`: absolute addresses the image lists (0: the data scan was used);
- `functions`, with how many came from each source (`scan` and `reloc` are the guesses);
  `blocks`; `tables`: jump tables of two entries or more;
- `first`: the pass in a fresh process, `warm`: the third one in it, in milliseconds;
- `skeleton`: an estimate of its size, each block and function start as a variable-length
  delta from the one before, and six bytes a table. Nothing is stored in this form yet.

Options:

- `--ran blocks.json`: `[[address, count], ...]`, the block starts a run executed
  (`blockCounts` of cork's diagnostics under `blockProfile`), at the image's preferred base:
  prints the share of them the skeleton has. An image loaded elsewhere needs its addresses
  moved back first.
- `--truth symbols.txt`: lines beginning with a function's address in hex, sorted, as
  `nm -n` prints them: with `--ran`, the share of the functions entered that were found, the
  first few lost, and the starts that are no symbol.
- `--json out.json`: the starts and blocks found.

Known limits: a packed image shows only its unpacker; a DLL is scanned as any image, by itself;
an x64 table is followed only where its base is a `lea` in the jump's own block, and is not
bounded by the compare before it; a jump to another function's start is taken for a tail call.

## regions.patch

The scratch change behind the figures of one region a function, on cork 8cbf42372, with
longest-forming.patch in it. It reads a global, `SKEL`, which a runner fills from the scan's
`--json`: `owner(address)`, the start of the function an address lies in; `looped`, the set of
blocks on a loop of their function; `tried`, a set; and, for the first figures only,
`ran(address)` from an earlier run's profile. Without `ran` it goes by the live hot counts. The
scan gives addresses as the file says them: shift them where the image loads elsewhere.

- `runtime/forming.js`: a hot block inside a known function has the function's start formed,
  once a function;
- `runtime/translated-once.js`, with PART=1 in the environment: a region stops at a block on no
  loop of its own that another region of the same function holds, with PART=2 at no block on a
  loop of the function either (the rule taken);
- `emit/region.js`: past 160 blocks, back edges go through the function's own dispatch;
- `region.js`, `emit/integer.js`: `mov r, [table + i*4]; jmp r` taken as a switch at 32 bits.

START=0, JT=0 and DISP=0 in the environment switch off the first, the last and the third.

Not in it: code written over, several executors, a store, any gate.

## doubled.mjs

Which guest code a run's regions hold more than once, and why:

    node tools/prototype/skeleton-scan/doubled.mjs game-<stamp>-blocks.json \
        --image Crysis.exe@400000 --image CryGame.dll@<base> ... [--top N]

The blocks file is one written with `regions` (a run with `blockProfile`); a base is where the
run loaded the image, in hex, its preferred one unless given. For each block held by several
regions one holder is taken as its own - a region of its function where there is one - and each
other copy is put to why it is there:

- `the same function`: regions that overlap inside one function, what one region a function
  removes;
- `callee formed in, on a loop`: a copy a call in a loop may be worth;
- `callee formed in, on no loop`: a copy nothing in the region repeats;
- `outside the images`: code no `--image` covers (system code, memory made at run time).

`never ran` is the share of those bytes in blocks with no count. `functions with more than one`
counts the regions that start inside one function.

What it cannot see: other executors' regions; a callee copied twice inside one region, if its
spans hold it once; a loop closed through an indirect jump. Functions are the scan's, so a
start it missed gives its blocks to the function before it.

## runs.mjs

Short `rep movs`, `rep stos`, `memcpy` and `strlen` of two trees, turn by turn in one process:

    node --import A/modules/cork/src/testing/workspace.preload.js \
        --import B/modules/cork/src/testing/workspace.preload.js runs.mjs 32|64 A B [rounds]

It imports Cellar by an absolute path; run it both ways round, the order alone moves a row.
