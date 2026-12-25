# The translator without garbage

A plan, 2026-12-25; step 1 and most of step 2 are done, the rest has no code. A number marked *expected* was
not measured.

**The aim.** Translating leaves nothing for the collector of either engine: at most 5 bytes an
instruction, where it was some 60 to form one and 200 to 250 to emit it. And no more wasm is made
than is used: at most 1.5 bytes made for each that lives after a load, none while a scene stands.

**The form.** What a stage gives the next is rows of 32-bit words in tables the thread keeps and
uses again: no object, closure, set or list for a region, a block or an instruction. The tables lie in
the workspace of the guest's memory. A stage in wasm could read the same tables, so the choice of
language is one stage's, made by its own measurement, and not the whole translator's.

## What is known

- **The engines differ.** V8 makes an object of a number it takes from a table of doubles in code
  it has not optimised, and a field that held one makes one at each read after. That was a third of
  the translators' garbage in SQLite (`whole.js`). JavaScriptCore (Bun 1.5) makes none for a number:
  its garbage is real objects, as many in cold code as in warm, 51 to 58 bytes an instruction to form.
  So a step is judged in both, and in a live run as well as on the images.
- **Where the time goes.** SQLite, 1 117 regions of 73 instructions, the fourth pass, one run,
  microseconds a region in V8 and in JavaScriptCore: forming it to learn what it is 69 and 55, forming
  it again with its instructions to emit it 106 and 97, emitting 493 and 434. In the first pass 146 and
  111, 140 and 167, 1 140 and 1 113. Decoding, within the forming, is 16 and 10 of it.
- **There is no one place.** 95 % of the garbage lies in some 300 functions: the form is changed, not
  the functions one by one.

## Steps

Each lands alone. Its gate: the modules' bytes as before over SQLite's and Lua's regions and the
images', the time of a region no longer, and the bound of its stage in `translation-garbage.test.js`
lowered to what it came to.

1. **Numbers and shapes** (done, not yet landed). Addresses are small integers from the entry on; a
   block's exit has all its fields from its making; a jump through a fixed slot looks for no table.
2. **What forming leaves** (`region.js`, `first-batch.js`; done for a translator's first forming, not
   yet landed). A region read before the next one is formed (`once`) is made in one room: its pages, the
   bytes read, its starts and marks are columns used again. A batch whole, bytes a region in
   JavaScriptCore: SQLite 32-bit 13 143 to 4 581, 64-bit 12 983 to 3 947. Left: the regions formed on
   the program's own thread, which are kept until they are published.
3. **Blocks as rows.** Start, end, where its instructions begin and how many, the kind of its end,
   where it goes, its flags; targets in one column for the region. The emitter reads them through
   functions of the row's number, so it changes a file at a time.
4. **A batch as rows** (`first-batch.js`, `batch-record.js`). A job and its answer are written once,
   where the other thread reads them: today each is an object, then words, then an object again.
5. **Instructions as rows.** A number for the operation, its sizes and flags, three operands of two
   words each. The longest step: the emitters read an instruction's fields in some 300 places. The
   object stays as a view of a row until the last reader is moved.
6. **Emitting** (`emit/`). No closure an instruction or a region, no list a block; the imports one
   object a thread; the module written where it is sent from.

## Modules made and thrown away

A module made and let go costs as much as one that lives, and in WebKit it stays for half a minute.
What throws them away is counted first: a region formed again larger, a relink, code written, a
module's room. Then each cause is met where it arises: the first wait before a region is formed again
(`reformWait`), regions bounded by their function (`functionStarts`), a relink that leaves out what
the program does not come to (`relinkUnrun`). Measured by bytes made over bytes live at the end of a
load and over a standing minute.

## Would a stage in wasm pay

Not known, and here is what is. After step 5 decoding and forming hold no object, so what a wasm
module would save there is their time: both times a region is formed they are a fifth to a quarter
of its translation, so at the most that much, were it to take none. Emitting is the rest, and most of
the code (`emit/`).
What the collector costs goes with the objects, in either language. The machine code of our own
JavaScript would shrink as well; in a WebKit tab it was a quarter of all machine code (47 of 191 MB,
Doom 3, one run).

So JavaScript stays while the garbage goes, and no stage is written twice to find out. The tables are
laid out so that code in wasm could read them as they are: should a stage move later, it is that stage
alone, by its own measurement in both engines.
