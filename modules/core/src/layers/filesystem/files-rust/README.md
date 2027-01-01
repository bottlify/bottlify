# Files in Rust

Paths, the shared tree, open files, transfers and file-backed views are off by default.
Only differential gates call them. Enabling the filesystem as a whole belongs to integration.

## Calling it

`files.js` opens the build for the run's shared memory through `system/rust-module.js`.
One engine thread owns the instance and its place. `dispose()` returns it exactly once.
Further calls to `path`, `info` or `device` throw even if Cellar has reused the place.
The place holds the version, active drive (initially C), 26 lengths, answer words, a packed
directory pool, case tables and reusable work space. Rust owns every write there.
The cold entry gets the size, operations, flags and word offsets from the compiled exports.

```js
const files = createFiles(run);
const k = files.numbers;
const length = files.path(k.FULL, 0,
    srcLow, srcHigh, units, units,
    0, 0, 0, 0,
    dstLow, dstHigh, capacity, capacity);
```

The wasm export `path` takes the state word first. The JS entry keeps the raw exports
private. Pass unsigned 32-bit words to JS. Its argument checks prevent narrowing an
out-of-range number into a different address. The wasm arguments and answer are i32.
Each span gives a byte address in low and high words, a count of UTF-16
units, then the resident prefix in units. An unused span is four zeros. The caller owns
the ranges and pins the resident input and writable output while the call runs. Supply
the text length excluding its terminator. The destination capacity includes its terminator.
Either input may overlap the destination. All spans must be aligned, within linear memory
and outside the instance's place.

* `NEED_A`, `NEED_B` and `NEED_OUT` identify the missing range by argument. Supply bytes
  from `address + 2 * resident` through `address + 2 * count` (exclusive) and repeat the
  same operation with the updated prefix. The output span must be writable in full.
* A text result below capacity and at least zero counts the units written before the final
  NUL. Read `files.info()` and `files.device()` before another successful text call.
  A result at least as large as capacity gives the required size including NUL.
  Capacity zero asks for that size.
* Bad spans, missing bytes and short buffers leave the output and retained state alone.
  The private scratch is cleared before return. `BAD_LAYOUT` and `BAD_RANGE` reject invalid
  descriptors. `INVALID_PATH` covers filesystem and shell refusals.
* `COMBINE` and `RELATIVE` write a single NUL on semantic failure when capacity permits.
  Two null inputs fail `COMBINE`. Two non-null empty strings produce a backslash.
  A null input to `RELATIVE` fails without writing. `APPEND` and `CANONICAL` preserve
  the destination on failure. A null span has both words of the address and both counts zero.
* `FULL` and `SHORT` can return negated Win32 errors. Unknown operations, flags and inputs
  past the supported limits return `UNSUPPORTED`. The JS entry throws with the operation
  and lengths so the owner can report the gap. There is no call back into JS.

## Operations

Use zero flags unless listed. All text is UTF-16, with no translation through host strings.

| Operation | Inputs and result |
| --- | --- |
| `PARSE` | Components joined by backslashes, retaining dot steps. |
| `RESOLVE` | A path. Returns its absolute spelling using the directory of its drive. |
| `CHDIR` | Resolve A and remember its directory and drive. Returns zero. |
| `SPLIT` | Directory, then a NUL and pattern when present. Info gives the pattern offset or -1. |
| `CLASSIFY` | Bit mask of `HAS_DRIVE`, `DRIVE_ROOT`, `ABSOLUTE`, `TRAILING`, `WILD` and `PLAIN`. |
| `SLASHES`, `SETTLE` | Convert slashes, or settle an absolute path already using backslashes. |
| `FULL` | GetFullPathNameW spelling. Info gives the file part in units or -1. |
| `SHORT` | GetShortPathNameW spelling with `EXISTS` or `PARENT_EXISTS` from lookup. |
| `LEGAL_83`, `IS_LONG` | 8.3 legality (bit 0) and spaces (bit 1), or the shell's LFN test. |
| `CANONICAL`, `COMBINE`, `APPEND` | Shell canonicalization of A, or composition of A with B. |
| `RELATIVE` | Shell path from A to B with `FROM_DIR` and `TO_DIR` flags for directory endpoints. |
| `FOLD`, `MATCH` | Windows uppercase per unit, or filesystem pattern A against B (0 or 1). |
| `EXPRESSION`, `NATIVE` | Rewrite a Win32 mask, or match NT expression A against B (0 or 1). |

For `PARSE` and `RESOLVE`, info holds the drive's ASCII code in the low byte (zero if
absent), `ROOTED` for an input with a root and `PATTERN` if any component was a mask.
The device word holds up to four uppercase ASCII bytes, low byte first, or zero.
A device suppresses the input components before the directory walk.

The caller establishes directory existence before `CHDIR`. Only the active drive supplies
a base for `FULL`, as in kernel32. `SHORT` keeps the original spelling on this volume, which
has no aliases. Its wildcard test first resolves the drive GUIDs from `kernel32/drives.js`
under both local namespace prefixes, including mixed-case spellings.
The shell's canonicalizer and composition helpers split only on backslashes.

## Host Unicode data

At creation, JS passes the uppercase value of Rust's probe U+0277 to
`start(word, version, probeUpper)`. Rust selects the Unicode 17 table when the probe
stays U+0277 and adds the Unicode 18 mappings when it becomes U+A7DD. It refuses an
unknown probe value before writing. There is no runtime version check or per-call host
case conversion. These profiles cover the observed Unicode 17 and 18 differences.
Other Unicode revisions may need further mappings.

`FOLD` and `MATCH` use the one-unit round trips of `system/text.js`'s `upcaseUnit`.
The four new BMP pairs also install their inverses for `RELATIVE`. These operations
compare surrogate halves separately. `NATIVE` expands full uppercase in its work area,
including the 16 new supplementary pairs and the two-letter `SS` expansion of U+1DF95
in Unicode 18. Both matchers work backwards over a single row, without recursion.

## Shared volume

Create one volume on the run owner. Pass only its `place` and the run's memory to each
worker. Each worker opens the same Cellar memory and attaches once. The existing
`createFiles(run)` path API is unchanged.

```js
const volume = createFileTree(run, 4096);
const tree = openFileTree(run, volume.place);
const k = tree.numbers;
const made = tree.call(k.CREATE_FILE, 0, msLow, msHigh, 0, 0,
    srcLow, srcHigh, units, units, 0, 0, 0, 0, 0, 0, 0, 0);
tree.dispose();
// After all workers have detached and no more can join.
volume.dispose();
```

`tree.call` checks the attachment lifetime and passes fixed arguments to wasm with
the tree word, slot count, private word and ticket. A wrong tree version, placement,
capacity or Unicode probe prevents attachment. Only Rust writes the tree. Each
attachment has private case tables and match space and must stay on one thread.
The owner refuses disposal with live attachments. Successful disposal retires every
saved call from that attachment. It returns `BAD_LAYOUT` before checking arguments,
even if Cellar reuses both places and the volume issues the same ticket. Repeated
disposal does nothing. Discard the volume descriptor when the owner releases it.

The tree has a fixed slot budget including its root. `tree_bytes(slots)` gives the
exact allocation. Tree version 0x465403 uses 1100 bytes plus 580 per node and 2020 per
handle row including its share of the page index. Each node includes room for a
255-unit name. Slots return to a free
list. A directory's children form a treap ordered by
folded UTF-16. Paths are assembled from parent links. A file number is independent
of a slot and survives a move. The root is 5, others start at 64 on first request and
are never recycled. A separate chained index resolves numbers.

Every call takes the same short-lived atomic lock, including lookup and the two
passes of a listing. Contention after bounded retries returns `BUSY`. The caller can
retry without holding anything in the module. There is no sleep, callback or host
operation under the lock. A trap or a thread lost inside the lock ends the run.
A full tree or exhaustion of positive i32 file numbers returns `NO_ROOM`.

### Tree calls

Pass unsigned 32-bit words. Missing or invalid words return `BAD_RANGE` before wasm
can narrow them to a different address or operation. The arguments
are operation, argument, modified milliseconds low/high, file size low/high, A, B and
output. Each span is address low/high, count and resident prefix. A and B count UTF-16
units, output counts **32-bit words**. Use zeros for unused values. Callers must pin
stable inputs and exclusively writable output for the whole call. No span can touch
the tree or any attached workspace and the output must not overlap input. The
`NEED_A`, `NEED_B` and `NEED_OUT` protocol is the same as for paths, using four bytes
per missing output word. Retry with the missing prefix supplied. Refusals leave
the tree and output unchanged, except for the guest I/O count described below.

A is a resolved volume-relative path with backslashes, no drive or leading separator.
The empty path means root. Resolve devices and dot steps first. Literal trailing
spaces and dots survive. B is a mask for `LIST` or the new path for a move. Negative
results are the exported refusal constants. Unsupported calls return `UNSUPPORTED`
for the integrating entry to report. Success is zero except as follows.

| Operation | Behaviour |
| --- | --- |
| `STAT`, `PATH_OF_ID` | One record by path, or by number in the argument with empty A. |
| `LIST` | One record per match in index order. An empty mask selects all children. |
| `FILE_ID` | Return the number, assigning it if necessary. |
| `CREATE_FILE` | Use supplied milliseconds and Win32 creation attributes. Return 1. |
| `CREATE_DIR` | Return 1 for a new directory or 0 for an existing directory. |
| `INDEX_FILE`, `INDEX_DIR` | Insert under an existing parent. Arg is hidden (0 or 1). Return 1. |
| `SEAL` | Make media read-only. Numbering remains available. |
| `SET_ATTR`, `CLEAR_ATTR` | Apply Win32 settable bits or restore the volume default. |
| `SET_MODIFIED` | Store the supplied signed millisecond pair. |
| `RENAME`, `REPLACE_FILE` | Move or respell. Only the latter replaces a writable file. |
| `REMOVE_FILE`, `REMOVE_DIR` | Delete a writable file or an empty directory. |

Index calls take signed milliseconds and an unsigned file size (zero for directories).
Parents must already exist. Indexing uses the supplied spelling for a new name and
rejects an existing name.

A move checks the target, collisions, cycles and descendant lengths before writing.
As in `filesystem/module.js`, a moved directory and directories below it take
the default DOS epoch again. Files keep their times. Both keep numbers and attributes.
Deletion respects Win32's read-only file bit. The directory bit comes from the node.

The three record operations return the total words needed. A capacity below that
count writes nothing. A zero count is an empty list. Each record starts with the
nine words of WIN32_FILE_ATTRIBUTE_DATA including the three equal FILETIMEs. It
continues with `ENTRY_ID` (0 until assigned), `ENTRY_RAW` and `ENTRY_SET` (distinguish
zero from unset), `ENTRY_MS` (two words), `ENTRY_LENGTH` (units without NUL) and
`ENTRY_PATH` (case-preserving path, NUL, zero padding). The compiled exports supply
the offsets. Advance by `ENTRY_PATH + 1 + floor(length / 2)` words.

## Open files

The same `tree.call` and the same volume lock cover all calls below. Two attachments
can use one handle. Detaching a worker leaves its opens alive. Close the handles
before disposing the volume. Up to 256 simultaneous attachments register their work
areas in the header. Each attachment and the owner expose `handles`, read once from
`handle_capacity(slots)`. This is the slot count clamped to 16 through 4096.
There are that many places each for handle aliases, open descriptions and locks.
Exhaustion returns `NO_ROOM` before any create, truncation or other change.

The result of an open is a positive, volume-local token for the kernel handle table
to retain. Its low 12 bits after subtracting one select a row. A generation prevents
reuse of a closed token. A row retires after 524287 issues. Tokens are separate from
guest HANDLE values and the tree's file numbers. Independent opens have independent
positions. Duplicates share one position, sharing agreement and delete-on-close flag.
The granted mask and lock ownership belong to each alias. The final close drops the
sharing agreement. The guest kernel owns numbering, protection from close and inheritance.

Use the existing arguments in this order, with zeros in unused fields.

```js
const token = tree.call(k.OPEN_FILE, desired, msLow, msHigh, disposition, share,
    pathLow, pathHigh, units, units, flagsLow, flagsHigh, 2, 2, outLow, outHigh, 2, 2);
```

In the table, X and Y are the two low/high pairs after the argument. Each pair is
little-endian. Where they hold separate fields the low word comes first. The argument
is a live token except on `OPEN_FILE` and `IS_OPEN`. Success is zero unless specified.
Negated Win32 errors include `FILE_EXISTS` (-80) on create-new and `INVALID_HANDLE`
(-6) on a stale or unknown token. A required output shorter than specified gives
`BAD_RANGE`, with no change. All output counts are in words.

| Operation | Inputs and successful answer |
| --- | --- |
| `OPEN_FILE` | Return token. Write last error (0 or 183) then the granted mask. |
| `OPEN_ASYNC` | Same arguments. Open in overlapped mode, optionally unbuffered. |
| `IS_OPEN` | A is the path. Return 1 if any open still holds this name, otherwise 0. |
| `GRANTED` | Return the mapped mask, including 0x1f01ff for all rights. |
| `DUPLICATE` | Y holds desired access and options. Return the resulting token. |
| `CLOSE_FILE` | Release the alias and its locks under the current name. |
| `HANDLE_ID` | Return the tree's file number, assigning it as `FILE_ID` does. |
| `POSITION`, `FILE_SIZE` | Output two words, low then high. |
| `SEEK` | X is signed distance, Y origin. Output the new position in two words. |
| `SEEK_LONG` | Sign-extend X low alone. X high must be zero. Same origin and output. |
| `LEGACY_SEEK` | As above for _llseek. An invalid origin gives NEGATIVE_SEEK. |
| `SET_END` | X is modified milliseconds. Cut or extend to the position. |
| `FLUSH_FILE` | Validate the file handle. Ordinary file writes have no stream buffer. |
| `LOCK_RANGE`, `LOCK_SHARED`, `UNLOCK_RANGE` | X is unsigned start, Y unsigned length. |
| `MOVE_HELD` | A is the destination. Y is 1 to replace. The alias must have DELETE. |
| `DELETE_PENDING` | Y is 1 to mark or 0 to clear pending deletion. Requires DELETE. |

For `OPEN_FILE` the argument is desired access. X is modified milliseconds and Y
holds disposition and share. A is the path. B is empty or two UTF-16 units containing
one flags DWORD. For `DUPLICATE` option bit 1 copies the grant and bit 0 replaces
the source in place. Seek origins are 0 for begin, 1 for current and 2 for end.
`LOCK_RANGE` takes an exclusive lock. Unlock requires the exact owner and range.

Dispositions 1 through 5 mean CREATE_NEW, CREATE_ALWAYS, OPEN_EXISTING, OPEN_ALWAYS
and TRUNCATE_EXISTING. The last requires GENERIC_WRITE itself. Generic rights,
MAXIMUM_ALLOWED and the implicit wait and attribute rights follow `kernel32/files.js`
and `kernel32/access.js`. Supported flags are the settable attributes, the ignored
directory bit, BACKUP_SEMANTICS and DELETE_ON_CLOSE.
`OPEN_ASYNC` also accepts FILE_FLAG_OVERLAPPED (implicit) and FILE_FLAG_NO_BUFFERING.
`OPEN_FILE` keeps its previous flag checks. Duplicates share the mode.

### Sharing and key limits

All attachments to one tree share its open descriptions and locks. Separate trees
and the JS sharing table are independent. As in `internal/handles.js`, each new
open checks both directions against every existing open for that name. Each side
must share the other's read or execute (bit 1), write or append (bit 2) and delete
(bit 4). Higher share bits are ignored. If either side holds none of those rights,
the pair cannot conflict. An unrestricted directory grant has zero sharing intent
as in `holdFolder`. Metadata-only opens still count for `IS_OPEN` and block replacement.
Duplicating or narrowing a handle leaves the original sharing terms in force until
its final alias closes.

Name deletion and moves check delete sharing. A replacement target must have no
opens. A directory move checks the subtree before changing it. A held move uses
the open's DELETE right. Live nodes move with their handles. As in the JS overlay,
immediate name deletion leaves opens sharing the old spelling. Size reads as zero
until that name takes a new file. A pending deletion refuses new opens and runs
when the final open goes away. DELETE_ON_CLOSE sets pending on the final alias
of that open.

Live opens and sharing use tree nodes up to the tree path limit. Taking a lock
or unlinking a name with live opens requires saving the full volume-relative path.
Each saved key fits **260 UTF-16 units** including backslashes, excluding the drive,
root separator and terminator. A longer key returns `UNSUPPORTED` at that step
without truncation or changes. After the last close an unheld long path can be
removed normally. A detached name still participates in sharing and `IS_OPEN`
by folded spelling until the last close or rebinding to a new node.

Lock keys keep the name at acquisition and compare it case-insensitively. A rename
leaves those keys in place. Unlock and close look under the current name as in kernel32.
A requested empty range never collides. An existing empty range acts as a point.
The exclusive end can be exactly 2^64. Shared requests can overlap their own
exclusive lock, and exact unlock drops the exclusive lock first. As in the reference,
reads and writes do not consult this lock table.

## Resident transfers

For `READ_FILE` and `WRITE_FILE`, A and B use **bytes** and may be unaligned.
A is the guest buffer and request length. B is a contiguous loan starting at file
offset zero. It must belong to the file number in Y low, obtained with `HANDLE_ID`.
Y high is zero. X is modified milliseconds for writes and zero for reads. The
one-word output is the transferred count. The caller pins all three disjoint
spans for the call, with exclusive access to the destination and count. The keeper
must supply the current body under the given number and keep writes to it. Rust
checks the number against the open and retains no borrowed address.

`NEED_A` or `NEED_B` requests the suffix from address plus resident through address
plus count, exclusive. `NEED_OUT` uses words. A stale body number returns `BAD_LAYOUT`.
A declared body too short for the transfer returns `NO_ROOM`. These answers leave
all bytes untouched. Win32 handle, access and write-protection failures zero the
count as the handlers do. A short read at EOF succeeds. Writes through append-only
aliases start at EOF. Both operations advance the shared position by the count
from the transfer start. A cut shortens the stored prefix. Extension reads as zeros
and the next write beyond the prefix zeroes the gap before publishing the new size.

## Page loans

`openFileTree` exposes one more numeric entry, using the same volume, lock, work
area, ticket and file tokens as `call`. The arguments after the operation are
unsigned words. Split each address, file offset and timestamp low word first.

```js
const answer = tree.io(op, token, number, flags, offsetLo, offsetHi, msLo, msHi, length,
    aLo, aHi, bytes, resident, bLo, bHi, pages, present, outLo, outHi, k.IO_WORDS, ready);
```

Use zero for unused fields. A is a contiguous guest byte span, B an aligned array
of page descriptors, out an aligned six-word reply. The last two counts of each
span are capacity and resident prefix, in bytes, descriptors and words respectively.
`NEED_A`, `NEED_B` and `NEED_REPLY` request the missing suffix. A transfer uses
the entire requested A length. A map needs residency only through the view's end.
For I/O use the file number from `HANDLE_ID`, including for section operations.
The number guards against stale loans across deletion and name reuse. The caller
must pin the **current** file pages, even across a concurrent change of cursor.
Loans expire on return. The keeper must retain changed bytes, including dirty pages,
and ensure that another caller cannot present an older copy of the same number.

One page is `PAGE_MASK + 1` bytes (4096). B has at most 4096 entries in strictly
increasing file-offset order. Each occupies `LOAN_WORDS` words.

| Words | Meaning |
| --- | --- |
| 0, 1 | Aligned page offset in the file. |
| 2, 3 | Run byte address of that page's first byte. Zero for zero room. |
| 4 | Capacity through the last byte lent, at most one page. |
| 5 | Resident source bytes from the start of the page, at most capacity. |
| 6 | 0 read, 1 mutable, 2 permanent disk-full on write, 3 read failure. |

The tree, all attached workspaces, A, B, reply, page capacities and live views
must be disjoint. Rust validates all loans, even unused ones. The caller excludes
concurrent writes to descriptors and to bytes under examination and supplies
exclusive destinations. The module retains no pointer into B. It keeps only page
metadata and the live view addresses. No second cache or guest buffer is allocated.

`NEED_PAGE` writes **only words 1 through 5** of the reply. They give the file number,
page offset low/high, source prefix required, and mutable capacity required (zero
for a read). Bring those bytes, provide the room, and issue the operation again.
A retry checks the current cursor and identity again. A whole-page overwrite can
ask for room alone. A partial write preserving a suffix needs the old page through
that suffix. Reads need only the part through the last requested stored byte. Missing
pages in holes read as zeros. Every required page and every new index row is checked
before the first transfer, including for a read or a map that settles dirty views.
The count, file, views, cursor and tree survive a miss byte for byte.

To settle a marked view, Rust first checks for readable bytes. If any are
missing, it asks for the stored prefix through the last byte to compare across
eligible views, or through the end of the requested read if that is farther.
Bytes in holes compare as zeros. Only a difference can require a mutable page,
including any stored suffix to preserve. This can take two requests. Each retry
compares the current view and loan bytes again. An unchanged range needs no
write permission, index row or revision, even on a full disk. Its file metadata
stays unchanged.

| Operation | Inputs and successful answer |
| --- | --- |
| `PAGE_READ`, `PAGE_WRITE` | File token, A and B. Reply 0 is the count. Advance the shared cursor. |
| `READ_AT`, `WRITE_AT` | As above at offset. Reply 1 is completion status. |
| `LEGACY_READ`, `LEGACY_WRITE` | _lread and _lwrite counts. Write uses the cursor even for append. |
| `PAGE_INFO` | Number and aligned offset. Reply 0 is valid bytes, 1 is dirty revision or zero. |
| `PAGE_SAVED` | Same, flags is the nonzero revision saved. A stale acknowledgement returns BUSY. |
| `SETTLE_VIEWS` | Number, offset and length in the file, B. Zero length means through EOF. |

For transfers, maps and flushes pass the modification time to use if the operation
writes. Explicit offsets advance a synchronous cursor and leave an overlapped cursor
alone. Append-only WriteFile still starts at EOF. Unbuffered overlapped completion
returns `IO_PENDING` **after** committing, with STATUS_END_OF_FILE for a nonempty
read returning zero. Other completion statuses are zero. A null nonempty guest span
gives NO_ACCESS on read or INVALID_USER_BUFFER on write. Ordinary Win32 failures
clear the count, legacy failures leave it untouched. A short read succeeds.

Each node has a contiguous prefix and a sorted index of changed pages shared across
opens. Cutting drops whole pages and clips the surviving prefix, invalidating a
pending save of that tail. Extending never revives discarded data. An acknowledged
page wholly represented by the contiguous prefix releases its index row. Sparse
pages can retain rows when clean. The index holds 16 rows per handle slot across the
volume. Revision exhaustion at 0xffffffff and index exhaustion give `NO_ROOM`.
The original contiguous calls use the page path while views, section holds or index
rows exist. Their B is still a flat loan and must cover any page that needs settling.
An original flat read has no timestamp argument and uses zero for a mapped write-back.

## File mappings

These are ordinary unnamed data sections of numbered files. Token types are separate
as in the kernel table. Allow one section and one view per handle slot independently.
The caller supplies the reserved view address in A, on a 64 KiB granule, and pins
it until unmap succeeds, even if the opening attachment goes away. The volume refuses
disposal while any section or view remains. Joining checks retained addresses under
the volume lock and can encounter contention.

| Operation | Inputs and successful answer |
| --- | --- |
| `CREATE_MAPPING` | File token, flags = protection, offset = maximum size (zero uses EOF). Return section token. Reply 0..3 = size low/high, grant, attributes. |
| `CLOSE_MAPPING` | Section token. Drop this hold independently of its views. |
| `MAP_VIEW` | Section token, flags = FILE_MAP access, aligned offset, length (zero for remainder), A and B. Reply 0..3 = address low/high, length, protection. |
| `VIEW_INFO` | Number zero, offset = interior address. Reply = file number, length, file offset low/high, original protection, page marked (0 or 1). |
| `DIRTY_VIEW` | Offset = address, length = bytes written. Mark every touched page. Zero length touches nothing. |
| `FLUSH_VIEW` | Offset = interior address, length = bytes, B. Clip to view end, zero through end. |
| `UNMAP_VIEW` | Offset = exact base, B. Settle the whole view before releasing it. |

View calls take token zero after the map. A zero-sized file mapped without a maximum
returns -1006 (ERROR_FILE_INVALID). This is why `io` has its own `NEED_REPLY` code.
The data section size limit is 16 TiB less 64 KiB. Read-write sections grow the
file immediately. A write-copy section can extend past EOF without growing the file.
Mapped files may grow but cannot shrink or be overwritten by a truncating open.
Deletion, disposition and replacement see the holds. A writable section or any view
of it requires future opens with data access to share writing. A read-only section
adds no sharing requirement. A view keeps its own hold after both handles close.
The pending-name walk runs on final handle closes as in files.js. If the last hold
is a view, unmap leaves the name pending until the next such close.

Report guest writes through `DIRTY_VIEW` before the next operation. A write-copy
page becomes private at its first write. Handle writes update overlapping views
except private pages. Reads and new views settle the intersecting written pages in
map order. Flush compares the marked bytes and propagates only differing runs so a
second writer's unrelated edits survive. A flush cutting a page leaves it marked
until the full page or whole view is settled, even if the flushed bytes agree.
A disk-full refusal keeps the view and all dirty bits for retry. A view flush
writes to the file in the run. Saving those page revisions to persistent storage
is separate.

## Gate

Use rustc 1.100.1 and the existing `files` part in `scripts/build-rust-bytes.mjs`.
The central runner regenerates this part and runs one gate at a time across machines.
From the repository root, under that scheduling reservation, use

```sh
dir=modules/core/src/layers/filesystem/files-rust
env CARGO_NET_OFFLINE=true TMPDIR="$PWD/$dir" node --input-type=module -e "
    import { buildPart, PARTS } from './modules/core/scripts/build-rust-bytes.mjs';
    import { writeFileSync } from 'node:fs';
    writeFileSync('modules/core/src/' + PARTS.files.target, buildPart(PARTS.files));"
node --import ./modules/cork/src/testing/workspace.preload.js --test --test-concurrency=1 \
    "$dir"/*.itest.js
```

The gate checks the source hash, imports, layout and operations on Cellar runs of both
widths. The wide run crosses 4 GiB mid-string. Four seeds change drives and send paths through
the original filesystem helpers and wide handlers. Checks include all UTF-16 units for
folding, overlapping destinations, guard words, size queries, interrupted input and output,
overflow and a full directory pool. A retry is compared byte for byte with a direct call.
Shell tests compare the input and destination buffers with the W handlers, even on failure.
Both widths exercise the last page and reuse the exact placement after release.
The host run compares all 65,536 units with the live JS oracle. Separate cases on each
width inject both observed probe values into Rust and check the supplied mapping pairs,
including wildcard matches, relative paths, the expansion and unmapped neighbours.

The tree gate compares seeded mutations, errors, spelling, times, attributes, numbers
and sorted listings with `createOverlay`. Each seed also runs without interruptions
for a byte comparison of the final trees. Directory moves use the actual filesystem
module. Both widths race four Cellar workers on one volume. Other checks cover the
last slot, deletion and reuse, sealed media, full paths, and short or interrupted
spans. Both widths reuse the exact volume and attachment places and check that
saved calls leave the new volume untouched. The wide run also places a tree above 4 GiB.

`handles.itest.js` alternates two attachments to one volume. Its oracle uses the
filesystem module, a memory-store fixture, `createVolume`, `createHandleTable`,
the real wide file handlers and `createThreadingFunctions` for DuplicateHandle.
The threading host retains the volume node and uses the file handlers' close entry.
Two seeded runs per width compare errors, grants, counts, positions, sizes, metadata
and bytes. Each repeats without interruptions for a final byte comparison.
Directed cases cover zero-length lock points, an exclusive end at 2^64 and overflow,
deleted names through the last alias close, name reuse, pending deletion, unwritable
aliases, failed truncation, exhaustion and malformed spans. A Rust capacity case
checks sharing, locks and unlink at 260 and 261 units on both widths.

`paging.itest.js` is the separate page and mapping gate. It needs the workspace
preload, memory64, and the real Cellar keeper fixture used by the production page
file. Run it alone under the same scheduling reservation. It uses the actual
filesystem module, volume, file handlers, mapping handlers and view agreement.
The guest fixture supplies address reservations, completion observations and write
watch pages. Two seeded runs per width repeat directly and with interruptions.
The gate compares answers, sizes, cursors, page bytes, all view bytes and final
tree and loan memory. The seven-byte fixture denies writes in the production
mapping path and checks a partial flush, failed unmap, reversion and overlapping
writers of different lengths. A separate case fills the page index before an
unchanged flush and unmap. Other cases include partial residency and late misses,
disk full, copy-on-write, delayed deletion, stale tokens and saves, view lifetime
across reattachment, sparse windows above 4 GiB on both widths, and a guest
buffer crossing 4 GiB on memory64.

## НЕ НАПИСАНО

* Activation, run reporting and guest ABI adapters, including ANSI and OEM conversion,
  guest page translation, filling a missing range and publishing last error and pointers.
* Inputs beyond 32,767 units, either matcher operand beyond 4,096 units, and more than
  32,768 directory-tail units across drives (`NO_ROOM`). Shell MAX_PATH rules still apply.
* Drive mounting and dispatch, layer merge, tombstones, source and writable store keys,
  hard links, junctions, reparse points, UNC storage, alias generation, lookup for short
  names and cross-volume moves. Indexed entries supply metadata alone.
* Dynamic capacity, saved number restoration, crash recovery, directory change watches,
  current-directory restrictions, native directory query cursors and guest find
  structures. Listings currently require room for the whole result.
* Kernel HANDLE publication, cross-process inheritance, process teardown, native
  opens, extended disposition/rename flags,
  POSIX deletion, devices, reparse resolution and sharing across separate trees
  or with JS opens. Pending deletion uses the node.
  Moving or explicitly unlinking a pending name returns `UNSUPPORTED`, as do lock
  and detached-name snapshots over 260 units. Re-creation under moved ancestors is
  outside the differential contract. Positioning uses exact 64-bit integers.
  JS loses precision beyond its safe integer range. A positive seek overflowing u64
  returns `UNSUPPORTED`.
* Cellar keeper lookup, pinning and publication, eviction, cache-miss driving,
  grouping 4 KiB loans into the page file's 1 MiB pieces, persistence of size
  changes and dirty data. The revision is a save acknowledgement guard. It does
  not pin a body or certify the provenance of a loan. Flat-only writes remain
  synchronous loans without revision tracking. Guest spans are contiguous and
  limited to 0x7fffffff bytes. Guest scatter/gather, native I/O status blocks,
  ReadFileEx and WriteFileEx routines, OVERLAPPED decoding, ports, events, waits,
  pipes and consoles remain outside this entry. The guest adapter still owns
  optional pointers, guard and access faults, ambiguous DWORD returns, last
  error, and invalidating guest code after a write.
* Named and anonymous sections, SEC_IMAGE, native section calls, duplicated
  section handles and reduced grants, placeholder replacement, virtual address
  allocation, protection changes, write-watch wiring, lazy frame mapping, turn
  scheduling and cross-process teardown. The view path copies into a pinned span
  of at most 16 MiB. It settles by 4 KiB page instead of grouping comparisons in
  64 KiB pieces. JS write-back is incremental. Here a later shortage commits
  no earlier pages. The integrating caller must report any error returned by
  implicit settlement. Unrelated trees have independent address spaces.
* ISO, profiles, calendar conversion and persistence.
