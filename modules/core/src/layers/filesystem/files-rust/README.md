# Files in Rust

Paths, the shared tree, open files, transfers, views, ISO, profiles, time and drives
are off by default.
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
a base for `FULL`, as in kernel32. Standalone `SHORT` keeps the original spelling as
in JS. Its wildcard test first resolves the drive GUIDs from `kernel32/drives.js`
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

`tree.call`, `tree.io` and `tree.media` check the attachment lifetime and supply
the tree word, slot count, private word and ticket. A wrong tree version, placement,
capacity or Unicode probe prevents attachment. Only Rust writes the tree. Each
attachment has private case tables and match space and must stay on one thread.
The owner refuses disposal with live attachments. Successful disposal retires the
three saved methods. Each returns `BAD_LAYOUT` before checking arguments,
even if Cellar reuses both places and the volume issues the same ticket. Repeated
disposal does nothing. Discard the volume descriptor when the owner releases it.

The tree has a fixed slot budget including its root. `tree_bytes(slots)` gives the
exact allocation. Tree version 0x465404 uses 17512 bytes plus 896 per slot and 2020 per
handle row including its share of the page index. This includes two bucket arrays and
a shared pool of 4096 + 64 × slots words for source keys, store spelling and point data.
Word zero of the pool is reserved. The pool grows monotonically, even across unlink.
Each node has a 255-unit name and room for a 12-unit alias. Slots return to a free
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
directory bit, BACKUP_SEMANTICS, OPEN_REPARSE_POINT and DELETE_ON_CLOSE.
`OPEN_ASYNC` also accepts FILE_FLAG_OVERLAPPED (implicit) and FILE_FLAG_NO_BUFFERING.
Duplicates share the mode.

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

## Media entry

`openFileTree` binds `media` to the attachment and keeps the ticket private.
The same lock protects media operations on one tree. Use one live attachment per worker.

```js
const answer = tree.media(op, arg, aux, xLow, xHigh,
    requestLow, requestHigh, k.MEDIA_BYTES, ready);
```

Pass nine unsigned 32-bit words. On a live attachment a missing or invalid word
returns `BAD_RANGE` before wasm can narrow it. This includes both halves of X
and of the request byte address. After disposal even a malformed call returns
`BAD_LAYOUT` first. The JS method checks the words it receives. Write the request
fields as valid words too, since a typed array already narrows its inputs.

Direct wasm callers still pass the tree word, slot count, private word and ticket
before those nine words. They must retire those arguments on detach. A ticket
alone cannot distinguish a new owner that reuses both placements and the ticket.

The request is an aligned record of six disjoint spans A, B, C, D, E and OUT. Each is
four words giving byte address low/high, **bytes**, resident bytes. Use four zeros for
absent arguments and a nonzero address with zero counts for an empty string. Text
inputs are counted UTF-16 without a terminator. All pairs are low word first. Pin
the entire request, its inputs and exclusive destinations outside tree, work areas
and views. Limit individual spans to 0x7fffffff bytes. Never let a retained catalog,
snapshot, index or body overlap any other live allocation, even across calls.

`NEED_REPLY` requests the missing request suffix. `NEED_A` through `NEED_E` and
`NEED_OUT` request the missing span suffix. Complete that prefix and retry with
the same inputs. These refusals leave all bytes alone. Other failures use the
exported refusals or negated Win32 errors except where specified. A successful
boolean returns 1. Bit 31 of arg selects wide string output for profiles and drives.
Narrow text output uses Windows-1252. Character counts exclude the last NUL unless
the particular Windows list or size query includes it.

### Disc loans and enumeration

For `ISO_PROBE`, `ISO_OPEN`, `ISO_READ` and `ISO_FETCH`, A holds aligned six-word
runs sorted by image offset, with no logical overlap. Each gives the image byte
offset pair, memory address pair, byte capacity and resident bytes. Start each run
on a 2048-byte image sector boundary. Its capacity ends on a sector boundary or
exactly at a known physical EOF. The memory can be unaligned.
Pin the runs read-only outside all six spans. C is a separate aligned 12-byte reply.
Only `NEED_SECTOR` writes C, giving the first missing image byte offset pair and
length needed for that part of the sector. It leaves the index, destination, tree,
cursor and scratch unchanged. Supply the sector and retry.

On these four operations E is absent for unknown length or holds exactly eight
bytes giving the final physical image length, low word first. Zero length in that
pair means an empty image. Use the same length across calls for a given image.
Only the resident prefix is readable and a short prefix alone still requests
missing bytes. A known EOF clips requests even when a run covers a whole last
sector. A probe shorter than six bytes returns false. A short descriptor ends
the scan, keeping any previously selected descriptor. Without a primary this
returns `INVALID_DATA`. A directory ends at its available prefix. A file read
joins the available parts of its physical ranges, including any later extent at
a lower offset. A short read leaves the unused output suffix alone and advances
an open position by the count actually returned. The recorded file size stays
unchanged.

* `ISO_PROBE` tests the six bytes at sector 16. `ISO_OPEN` scans up to 64 descriptors,
  requires a primary descriptor and prefers the first Joliet level 1, 2 or 3.
  It returns the required bytes and writes only when aligned OUT fits the full index.
  The walk lists siblings before descending. It skips associated files, dot records
  and invalid names, strips file versions and joins successive multi-extent parts.
  Recording times include the signed quarter-hour offset. The depth limit is 64
  and the index accepts up to 2^20 entries. Repeated directory offsets are invalid.
* Walk the aligned index from word `ISO_HEADER`. The header has version `ISO_VERSION`,
  total bytes, entry count, serial, logical block bytes, block count, Joliet flag,
  label units, 16 words of zero-padded UTF-16 label and a reserved word. Each entry
  begins with `ISO_ENTRY_BYTES` fixed bytes containing total entry words, flags
  (hidden 1, directory 2), signed milliseconds pair (i64 minimum for absent),
  size pair, path units, leaf units, extent count and a reserved word. Next come
  the volume-relative UTF-16 path padded to a word and four words per extent.
  Each extent gives image byte offset low/high after extended attributes, byte
  length and file unit blocks plus gap blocks shifted left eight bits.
* `ISO_FIND` takes the exact index in B and path in D. Slashes normalize and the
  last matching folded name wins. It returns an entry byte offset or `NOT_FOUND`.
  `ISO_READ` adds A and C and reads at unsigned X into OUT, returning bytes copied.
  Reads stop at file size and skip interleave gaps.
* `ISO_MOUNT` takes the exact index in B. It preflights valid tree paths, prior
  parents, distinct names and slot capacity before inserting into a pristine
  tree. Success seals the tree and returns the number of distinct folded paths
  excluding root. A second mount returns `WRITE_PROTECTED`. Leave the raw index
  intact. It enumerates every version and is the source map for later reads.
* A folded path consumes one tree slot. The tree keeps the first spelling,
  accumulates hidden and directory flags and retains the last recorded time
  (DOS epoch if none). A file takes its last source size. For example, `DUP;1`
  and `dup;2` list once as `DUP`. Looking up `DUP` or `dup` in the index selects
  the last descriptor. Open the tree path, get its number with `HANDLE_ID` and
  call `ISO_FETCH` with that token in arg, number in aux and the same spans as
  `ISO_READ`. Supply the path in D in any matching case. Rust checks the grant,
  sealed path and size and reads the last descriptor at the shared position.

#### Larger ISO tables

Start with B absent for `ISO_OPEN` and A absent for `ISO_MOUNT`. The built-in
tables fit 8192 visited directories including root and 24576 distinct paths
respectively. On `NEED_ISO_WORK` retry the same operation with an exclusive,
word-aligned, zero-filled byte span in that field. Use `ISO_OPEN_GRANT` bytes
for the first open retry or `ISO_MOUNT_GRANT` for the first mount retry.
Double the grant on each further `NEED_ISO_WORK`. Keep the request and all
other inputs stable. Sizes must be powers of two from that first grant through
16 MiB. A 16 MiB open table and an 8 MiB mount table cover the entry limit
including the extra root visit. The grant is checked before use and restored
to zeros on return, including a late `NEED_SECTOR`. It can then be released.
A positive open size still requires a retry if OUT was shorter.

`NO_ROOM` on mount means the actual tree lacks slots. Use a fresh larger tree
and retry with the same index. One root plus the raw entry count is sufficient.
Neither shortage publishes a partial tree. The index itself must fit one
contiguous span of at most 0x7fffffff bytes. Paths must meet the existing
tree naming rules for mount, even if they can be enumerated in the raw index.

### Profiles

`INI_PATH` takes filename A and current directory B, selects the Windows directory
for a bare name and expands rooted and relative paths. OUT is UTF-16. A short buffer
returns the size including NUL. Resolve dot steps and select the volume before I/O.

Other operations take the volume-relative path in A and the same flat loan B used
by `READ_FILE` and `WRITE_FILE`. Arg low 31 bits hold the file number, zero for
an absent file. Supply the stored prefix and capacity for the entire new body.
The tree owns the current length. Use `FILE_ID` after creation. X gives modified
milliseconds on edits. C is section, D key and E default or new value. The parser
stops at NUL, accepts CR, LF and CRLF, and detects UTF-8 and either UTF-16 BOM.
Unmarked files use Windows-1252. Rewrites retain the mark and use CRLF.

* `INI_STRING` reads one value with matching outer quotes removed. Null C lists
  sections and null D lists keys. `INI_NAMES` uses the section-names API's spare
  space rule. `INI_SECTION` lists trimmed non-comment lines. OUT receives the
  bounded single or double terminated result. The return is the handler's count.
* `INI_INT` uses aux as default and writes a DWORD to exactly four bytes of OUT.
  `INI_STRUCT` verifies hex length and checksum before writing the exact OUT size.
* `INI_WRITE` replaces or adds a key. Null E deletes it and null D selects the
  whole section for deletion. `INI_REPLACE` supplies section lines in E separated
  by NULs. `INI_PACK` uses raw bytes E and adds the hex checksum. Leave OUT empty.
  Edits measure before creating or replacing. Insufficient loan capacity returns
  `DISK_FULL` without changing the body or metadata. A sharing refusal returns -32.
  A denied read can also write the default as the string handler does.

### Time and open-file records

* `FROM_DOS` and `FROM_SYSTEM` convert A (date/time WORDs or 16-byte SYSTEMTIME)
  to FILETIME in OUT. `TO_DOS` and `TO_SYSTEM` reverse it. DOS time rounds up
  to the next even second. `LOCAL_FILE` copies FILETIME for the UTC host.
  `COMPARE_TIME` compares A and B and writes the signed result in four bytes.
  `SET_CLOCK` refuses with -1314.
* `UTC_ZONE` and `UTC_DYNAMIC` write 172 and 432 bytes and return zero.
  `ZONE_LOCAL` and `ZONE_UTC` convert SYSTEMTIME A to OUT with optional 172-byte B.
  `DYNAMIC_LOCAL` and `DYNAMIC_UTC` use optional 432-byte B and C containing
  `ZONE_ROW`-byte records, each a DWORD year and DYNAMIC_TIME_ZONE_INFORMATION
  in enumeration order. Supply adjacent year rules at New Year. `ZONE_YEAR` uses
  arg year, B and C to write 172 bytes. `ZONE_ENUM` takes arg index and aux year,
  writes 432 bytes and returns 0, 259 or 87 directly.
* Use arg open token for `GET_TIME` (three FILETIMEs), `SET_TIME` (optional A
  last-write time, requires write attributes), `HANDLE_INFO` (52 bytes),
  `BASIC_INFO` (40), `STANDARD_INFO` (24), `TAG_INFO` (8) and `NAME_INFO`
  (byte length and UTF-16, partial prefix with -234). The single modified time
  supplies all dates. Pre-1970 writes are ignored.
* `DIR_INFO` uses arg directory token and aligned A, initially zero, retained by
  the caller per cursor. Allow 16 header bytes plus 104 bytes and two bytes per
  name unit per entry. `DIR_RESTART` replaces the snapshot. OUT receives
  FILE_ID_BOTH_DIR_INFO records with eight-byte strides, untouched gaps and a zero
  final offset. A short first record returns -234 and exhaustion returns -18.
  The snapshot retains names and metadata. IDs are looked up at emission so moving
  an unread file can give its old name number zero. A restart takes a fresh snapshot.
  A short first buffer defers a new capture here.
  Directory names and `NAME_INFO` reproduce the reference's code-point iteration.
  A surrogate pair contributes only its high unit followed by the next character,
  with zero padding to the original UTF-16 length.

### Drive catalog

Keep aligned A of `CATALOG_BYTES` under one tree's lock. Only Rust mutates it.
`DRIVE_INIT` resets it with arg uppercase current drive code and aux 1 below root
or 0 at root. `DRIVE_ADD` appends arg uppercase letter in enumeration order.
Aux 0 selects a fixed disk with optional label B, 1 selects CD with label B,
four-byte serial C and size X, 2 imports the exact ISO index B. Limits are 26
drives, 255 label units, 32 volume cursors and 32 DOS targets with 64-unit names
and 260-unit stored paths. Other calls take path or name B where applicable.

| Operation | Arguments and outputs |
| --- | --- |
| `DRIVE_MASK`, `DRIVE_LIST`, `DRIVE_TYPE` | Return mask, write root list, or return type. |
| `DRIVE_SPACE`, `DRIVE_BYTES` | Four geometry DWORDs or three byte counts as pairs. For bytes use aux 0 for directory or no stat, 1 missing, 2 file. |
| `VOLUME_INFO`, `HANDLE_VOLUME` | Optional D serial, component limit and flags, E system, OUT label. Handle form takes arg token and always writes wide. A short E can leave the label written. |
| `VOLUME_LABEL` | C new label. CDs refuse writes. |
| `VOLUME_NAME`, `VOLUME_PATH`, `VOLUME_PATHS` | GUID, root or root list in OUT. Name uses aux 1 for an existing non-root. Paths writes required characters to optional DWORD D. |
| `VOLUME_FIRST`, `VOLUME_NEXT`, `VOLUME_CLOSE` | First returns a token. Pass it in arg to advance or close. Names go to OUT. |
| `DOS_DEFINE`, `DOS_QUERY` | Arg definition flags and C target, or query into OUT. Null B enumerates. |
| `MOUNT_POINTS` | Arg zero-based link index, alternating DOS and GUID. D 12-byte unique ID, E device, OUT symbolic link, both wide. |
| `MOUNT_SET`, `MOUNT_DELETE` | Return -5 and -4390 respectively. |
| `HOST_NAME`, `HOST_NAME_EX` | Arg format for EX, D length DWORD, OUT name. |
| `VOLUME_QUERY` | Arg token, aux class 1, 3, 4, 5 or 7, X pointer bytes 4 or 8, optional E IO_STATUS_BLOCK. Returns signed NTSTATUS including partial writes. |

## Mounted namespaces

The following operations use the existing `tree.media` record. Paths are relative
to the volume root unless explicitly described as DOS paths. The path result is
UTF-16 in OUT. Success counts units before NUL. A short buffer returns the required
units including NUL and leaves OUT alone. All media span lengths remain **bytes**.

### Sources and names

Before any opens, stream each source's listed entries with `SOURCE_FILE` or
`SOURCE_DIR`, highest priority source first. A is the path, arg a positive signed
layer number, aux the hidden bit, X modified milliseconds (use DOS epoch when
absent), B the eight-byte size, optional for directories. Each accepted path returns
1. Missing ancestors become directories. A claimed folded path or a path below
a higher file returns 0. Supply canonical separators and no empty components.
Then stream the writable store using `WRITABLE_FILE` and `WRITABLE_DIR`. The same
size rule applies. A writable record sets store spelling and size, keeping the
first display name and inherited hidden bit and time. New writable entries use DOS
epoch. A directory stays a directory. Each record preflights slots and pool space
before insertion. Publish the tree only after the last record and any link replay.

* `SOURCE_KEY` takes A and returns the original source spelling and a four-byte
  layer number in D. The key identifies lower backing for any bytes still needed.
  `STORE_KEY` returns the owner's current writable key. `STAT` and `LIST` use the
  queried name's store spelling. Directory cursors use the first display spelling.
* `HIDE_SOURCE` unlinks A, returning 0 with the same checks as remove. Retained
  source keys keep deleted or moved paths, including implied directories, from
  being imported again. Recreating a name creates a new, empty file.
* `HARD_LINK` adds B as a name of A. Aux is zero or the destination drive code.
  `LINK_COUNT` returns the number of names. The body owns the number, size,
  attributes, write time, reparse data and page index. The oldest surviving name
  takes the owner slot on owner unlink. Opens on that name move with it. Sharing
  and pending deletion use the opened name. Sections hold the body.
* `NAMED_SIZE` writes the current unsigned size pair to exactly eight bytes of OUT.
  File and handle queries, mapped settlement, profile edits and truncation all use
  the same body. Neither the length of a loan nor a view length supplies EOF.
* `LONG_PATH` expands alternate names and intermediate junctions. `SHORT_PATH`
  uses aliases where available. JS creates none. `MAKE_SHORT` opts a name into
  aliasing, returning the alias length. B supplies an explicit legal name or a
  non-null empty string to clear it. Absent B generates an uppercase stem,
  tilde and decimal suffix from 1 through 999999, then up to three extension
  characters. Spaces and dots drop out, non-ASCII and illegal punctuation
  become underscores. Already legal names need no alias. Lookup checks long
  and short names in one directory. A rename drops the renamed leaf's alias.

### Reparse data and open

`SET_POINT` takes A, tag in arg, and the complete tagged buffer in B (up to
16384 bytes). For a point kept without its buffer, supply a resolved local target
in C. Local mount points and symlinks use the substitute name. Relative links
resolve from the containing directory. A cross-drive substitute is retained with
no local target and returns 0 on success. A directory must be empty. A mount
point requires a directory and a symbolic link requires an empty body.
`GET_POINT` returns the exact byte length and copies when OUT fits, with optional
tag DWORD D. A legacy mount point with only a local target synthesizes the
substitute and print names. `POINT_TARGET` returns the local path. `DROP_POINT` checks arg
against the tag when nonzero. These are storage operations below FSCTL dispatch.
Stat keeps the last component literal. Directory walking follows up to 63
intermediate substitutions. Opens follow the final point through up to 31
substitutions unless flag 0x00200000 requests the point itself.

### Number persistence

`SAVE_IDS` measures or writes a word-aligned image in OUT and returns bytes.
The first words are `ID_VERSION`, exact byte count and next unused number. Each
numbered or marked owner except root contributes number (zero if unassigned),
attribute bits, attribute presence, path units and the store key with a UTF-16
NUL and padding to a word. Rebuild names first, including hard links. Before
opening anything, pass the exact image in A to `LOAD_IDS`. It validates the
entire input and uniqueness of owners and numbers before publishing, advances
the number counter and returns records restored. B is optional zero workspace.
Above 8192 records retry `NEED_ISO_WORK` with `ISO_MOUNT_GRANT` bytes in B, then
double through 16 MiB. `RESTORE_ID` accepts one name A, number arg, aux 1 to
apply attributes X. Zero number leaves the number unchanged. Conflicting
assignments return `ALREADY_EXISTS`. `OPEN_ID` takes number arg, desired access
aux, share and flags in X low and high, and the usual eight-byte open reply
in OUT. It returns an OPEN_EXISTING token with normal sharing and access checks.

### Drives and moves

`BIND_DRIVE` takes the `DRIVE_ADD` fields and binds the tree once before opens.
CD binding seals it. Kind 2 requires a mounted ISO. Bound handle volume calls
can omit B. Use one exclusive catalog grant, serializing access across trees.
`ROUTE` takes catalog A and DOS path B. It returns a volume-relative path,
including empty for root. Unmounted drives return -15, another mounted drive
returns `NOT_SAME_DEVICE`, UNC storage paths return `INVALID_PATH` as in JS.
`ENTER_DIR` uses the same inputs and checks directory existence before changing
the current slot and drive. Null B drops the slot. `PROFILE_PATH` also routes
bare filenames under C:\WINDOWS and null B to C:\WINDOWS\win.ini.

Cold setup `openDriveMove(run, source.place, destination.place)` registers a
private attachment on each tree. Its saved `move(number, flags, msLow, msHigh,
requestLow, requestHigh, length, ready)` locks both trees for the call and
rejects identical trees. Use the same media descriptor and retry protocol.
Dispose the pair before retiring either tree. A saved method returns `BAD_LAYOUT`
after disposal even after both private addresses are reused.

* For a drive change supply number 0, flags `SWITCH_DIR`, catalog A and target
  DOS path B. The old drive remembers its directory but releases its deletion
  hold. The new drive holds the selected directory. This also works on CDs.
* For a move supply the source root's file number, flags 0 or 1 to allow file
  replacement, X the copy time, and A and B the two paths. C and D are source
  and destination arrays of at most 4096 page grants each. Visit files depth
  first in folded sibling order and round each file's size up to 4096 for the
  next start. Loan offsets use that concatenated address space. Sparse holes
  require no loans. E is an aligned eight-word reply. On `NEED_PAGE` words 1–5
  give source number, stream offset pair, required readable and writable bytes.
  Words 6–7 give the file-local offset. OUT is absent. Success returns the new
  root number. The copy preflights all pages, opens, names, slots and limits
  before replacing anything. JS may progress partway through a directory.
  This operation commits the entire branch together and assigns destination
  numbers in traversal order. Separate names become separate copies.

### ISO handoff, profiles and native enumeration

* `ISO_LOAD` accepts uppercase drive arg, sector runs A, optional open grant B,
  sector reply C, initialized catalog D, mandatory final length E and aligned,
  zero-filled index OUT. It returns the exact index bytes. With sufficient OUT it
  also mounts the folded index and binds the CD. Retry `NEED_ISO_WORK` starting
  at `ISO_OPEN_GRANT`, doubling through 16 MiB. On a mount refusal the provisional
  index returns to zero. Keep the successful index immutable. `ISO_HANDLE`
  takes token arg, number aux, A, exact index B, C, final length E and data OUT.
  Rust selects the last matching extent record saved at mount, checks its
  bounds, path and size, and advances only by the actual bytes available.
* `INI_PAGED` takes an existing INI operation in aux and the usual arg and X.
  B begins with six reply words and one integer default word, followed by up
  to 49 page grants. The reply uses the `NEED_PAGE` format of `io`. Flat and
  paged calls both preview dirty shared views in map order, skip private edits
  and zero holes. A rewrite preflights the entire result, updates shared views
  and marks indexed pages dirty. Shrinking a mapped file returns
  `USER_MAPPED_FILE`. Sealed volumes refuse edits.
* `NATIVE_DIR` takes directory token arg, class 1, 2, 3, 12, 37 or 38 in aux,
  X bit 0 for restart and bit 1 for single entry, optional expression B and
  optional 8- or 16-byte IO_STATUS_BLOCK E. Use a separate aligned zeroed cursor A
  with 20 header bytes, mask bytes and 104 bytes plus name bytes per match.
  The cursor remembers the mask on restart without B. Native matching uses
  full uppercase expansion. OUT receives linked eight-aligned records with
  zeroed gaps. An overflowing first entry is clipped and consumed. No match
  on capture returns 0xc000000f without touching E. Exhaustion returns
  0x80000006 and reports zero bytes. Compare NTSTATUS as unsigned bits.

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

`media.itest.js` is the separate wave 5 gate. After regenerating the files part,
use the same preload and serial runner with just this gate. It needs real Cellar
memory32 and memory64, a 4 GiB reservation on the wide run and a buffer reaching
above that boundary. The large directory case uses a 24578-slot tree and a
4 MiB test span. It extends a synthetic root directly because the fixture
builder keeps each path table in one sector. A two-slot tree checks both primary
and Joliet version collisions against `createOverlay` with `createIsoSource`.
Short physical reads and incomplete descriptor sets use `openIso` on truncated
images. Both widths check a forged ticket directly against wasm, reject invalid
JS words and repeat a profile creation after exact placement and ticket reuse.
The saved method must leave the new tree, workspace, request and body untouched.
Cases compare packed records, bodies, guard bytes, error replies and retries.
The source digest must match lib.rs.

`namespace.itest.js` is the separate wave 6 gate. Use the same regeneration,
workspace preload and serial runner with that one filename. It uses two live
Cellar trees, four attachments, the page-file fixture and a 4 GiB reservation
on memory64. Its first path crosses the boundary. The sparse disc puts one
physical extent above 4 GiB on both widths. Two seeds compare layered listings
and link changes to `createUnionSource` and `createOverlay`. Directed programs
compare the filesystem module, VFS, wide profile functions, file-time handlers,
native directory handlers and synchronous ISO reader. They move a name between
cursor reads, retry refused page and sector grants, compare the affected bytes
including guard regions and reopen by restored number. The digest assertion
requires regenerated bytes even when running only this gate.

## НЕ НАПИСАНО

* Activation, run reporting and guest ABI adapters, including ANSI and OEM conversion,
  guest page translation, filling a missing range and publishing last error and pointers.
* Inputs beyond 32,767 units, either matcher operand beyond 4,096 units, and more than
  32,768 directory-tail units across drives (`NO_ROOM`). Shell MAX_PATH rules still apply.
* Automatic dispatch from a run's drive number to its tree, process-specific
  current directories, preservation of a deleted inactive directory's spelling,
  remote shares and cross-drive reparse traversal. Current slots track the
  directory node and use its stored display spelling. `ENTER_DIR` alone cannot
  release a different tree's hold. Use the pair operation for a drive change.
* Session store import/export, durable tombstones, link and point record serialization,
  automatic copy-up of lower bytes, crash recovery and pool reclamation.
  `SAVE_IDS` only saves numbers, the counter and explicit attributes. Mounting
  sources assumes ordered, normalized input. Case collisions within a writable
  store reuse one node. Alias generation is opt-in and does not model an OEM
  code page or NTFS hash suffix. Handle reopening by number uses the owner name.
* Directory watches, dynamic capacity, guest find structures and automatic cursor
  ownership. `LIST` needs the whole result. `DIR_INFO` defers capture on a short
  first buffer and resolves the captured child name under the current folder.
  A renamed link follows older names in the order used to choose the next owner.
  A source name's hidden flag stays with that name. Explicit attributes follow
  the file. Identity spelling can differ after a parent directory moves.
  Reparse storage lacks GUID policy, link privileges and FSCTL-specific overflow
  and error conversion. Through a final directory link Rust holds the reached
  directory. JS can also retain the spelling of the link itself.
* `STANDARD_INFO` exposes the live link count and pending state and `TAG_INFO`
  the reparse tag. The shallow Win32 file-time handler hardcodes one link and
  leaves pending and tag bytes zero. The new cases check the underlying state.
* Kernel HANDLE publication, cross-process inheritance, process teardown, native
  opens, extended disposition/rename flags,
  POSIX deletion, device I/O, sharing across separate trees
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
* Host image selection, supplying final image length and larger work grants,
  sector cache fills, ownership of the index and automatic dispatch of sealed
  opens to ISO transfers. The caller ties the actual image to the immutable index.
  No UDF or Rock Ridge interpretation. Cross-volume copy from sealed media,
  mapped or pending names, streaming a move over multiple grant batches and
  replay of the JS store's incremental failures remain outside the move entry.
* Profile registry redirection, scanning guest strings and lists, process code
  pages and encoding history after deletion. Profile input fits 196612 bytes
  and 65536 decoded UTF-16 units, sections and keys 4096 each, E 131072 bytes.
  Rewrites beyond the decode budget return `NO_ROOM` before storing. Case comparison
  lacks contextual lowercase rules. Integer parsing saturates above u64 before
  conversion. A sharing failure has one error return even when a default was copied.
* Host time-zone database and population of year records, clock privileges,
  separate creation and access times, detached streams,
  pipe records, snapshot storage and cursor lifetime in the kernel handle table.
* Removal of drives, supplying path stat results, persisting labels and DOS names,
  publishing mount-manager buffers and translating volume enumeration tokens.
  Unbound trees need the handle's drive in B. Separate trees cannot safely
  update a shared catalog without a common lock.
