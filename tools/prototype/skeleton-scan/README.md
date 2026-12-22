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
