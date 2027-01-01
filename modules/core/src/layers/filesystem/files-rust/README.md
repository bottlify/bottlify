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

Each placement has a slot budget including its root. `tree_bytes(slots)` gives the
exact allocation. Tree version 0x465409 adds 1132 fixed bytes, four per node,
144 per handle row and four per page to the wave 9 placement. The page budget
is the larger of 16 times the handle capacity and twice the slot count.
This includes two bucket arrays and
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
pages can retain rows when clean. Both the index and retained grants have the
volume's page budget. Revision exhaustion at 0xffffffff and index exhaustion give `NO_ROOM`.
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
rejects identical trees for moves. Use the same media descriptor and retry protocol.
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

## Wave 7 kernel entry

The existing counted entries and their signatures remain available. Regenerate
both widths together. Workspace version 0x465306 includes guest width and identity.
Allocate with `bytes()`. Views carry a split guest base and process key. Neither
the old workspace nor the old tree layout is attachable.

Cold setup creates one tree, initializes a catalog with `DRIVE_INIT`, binds the
volume with `BIND_DRIVE` and mounts its sources through the existing media entry.
Give each worker an `openFileKernel(run, owner.place, lifetime, pointerSize)`.
Pass the process pointer size in bytes, 4 for x86 even on memory64 and 8 for x64.
The cold entry `bind_thread_abi(word, slots, local, ticket, lifetime, pointerSize)`
binds it once to the private attachment before the first call. The original
five-argument `bind_thread` and omitted JS argument retain the same-width default.
Every worker for a process must receive the same setting. The linker must
issue a fresh positive 31-bit lifetime for every attachment on the memory, even
after recycling both places. The returned `thunk` and `relocate` are raw wasm
exports. Dispose only after the worker has stopped issuing calls. The four leading
arguments are `word, slots, local, lifetime` from that attachment. All arguments
are i32. No JS conversion, access checks or state updates intervene on a live call.

`thunk(word, slots, local, lifetime, op, unit, frameLo, frameHi, K_BYTES, ready)`
accepts a four-byte aligned 248-byte frame in little endian order. Unit 1 selects
Windows-1252 by default and 2 selects UTF-16LE. Character and pointer widths are independent. The final
argument is the resident prefix in bytes. Use the exported offsets in words.

| Words | Contents |
|---|---|
| 0–35 | Nine API argument slots in declaration order. Each holds low, high, byte capacity, resident bytes. Use zero lengths for scalars. |
| `K_GUEST` | Word 24, scalar slot 6 for `K_FULL`, `K_MAP` and `K_ALIAS_MAP`. Guest address of the string buffer or view. |
| 36 `K_NEW` | Fresh kernel HANDLE from the caller, at least 64 and divisible by four. |
| 37 `K_EXPECT` | Generation for a file, section, search or view. Only the compatibility entry allows zero for ordinary handle calls. |
| 38–41 `K_CATALOG` | Span of exactly `CATALOG_BYTES` for drive and path calls. Serialize access across volumes. |
| 42–45 `K_ERROR` | Required span of exactly four writable bytes of thread last error. |
| 46–49 `K_GRANT` | Optional storage span for a page, view, search or new profile. |
| 50–51 `K_STAMP` | Milliseconds since the Unix epoch, low word first. |
| 52–53 `K_RETURN` | Two result words. HANDLE and DWORD results are zero extended. |
| 54 `K_NUMBER`, 55 `K_TOKEN` | Volume file number and generation. Scoped searches and maps also publish a generation. |
| 56–61 `K_REPLY` | Six service or I/O words. Only specified words change. |

Rebuild frames prepared with the earlier wave 7 offsets for words 36–51.
The three spans follow the two handle words. Their addresses are split into
two consecutive DWORDs, so four-byte frame alignment still suffices.
The wave 6 ISO record remains 40 bytes (`ISO_ENTRY_BYTES`).

Use NUL-terminated strings including the terminator in the span. Input text can
start at an odd address. A null argument is four zeroes. A view address passed
back to Rust is a scalar. Supply the actual accessible length for every borrowed
pointer. Spans must be disjoint from the frame, volume, all workspaces, retained
grants, views and each other. Full, long and short path output can overlap the
input path. The path is complete in scratch before the first guest write.

All borrowed spans, including the error cell and retained grants, carry full
Cellar addresses even for an x86 guest. Use both words of `K_GUEST` when the
address visible to the guest differs. Zero requests identity translation. Rust
checks the guest range before publishing a pointer. An x86 range may end exactly
at 4 GiB, with its last byte at 0xffffffff. A high backing address cannot be
silently narrowed. A string without a returned pointer needs only its backing.
Slot 6 keeps its usual meaning for other calls, including DuplicateHandle flags.

Zero status means a guest answer, including failure. Read the result and the
guest's error cell. For example a successful ambiguous DWORD size or seek clears
last error even for 0xffffffff. Other successes can leave the cell untouched.
Failures of create, reopen, first search, first volume, attributes, compressed
size, DWORD size and DWORD seek return 0xffffffff. Other failures return zero.
An unsuccessful read or write zeroes its supplied count. Services below return
a negative status directly, leaving guest bytes, the error cell and state intact.
Retry the original call after servicing it. Keep arguments and generation stable.

| Status | Service |
|---|---|
| `NEED_REPLY` | Supply the entire frame. No frame words written. |
| `NEED_ARGUMENT` | Reply 0 gives the first incomplete span. Arguments are 1–9, catalog 10, last error 11 and grant 12. |
| `NEED_HANDLE` | Reserve a kernel number before issuing the open, duplicate or search. |
| `NEED_PAGE` | Reply 1–5 give number, aligned file offset low/high, readable prefix and writable capacity. Number zero requests initial profile storage. |
| `NEED_VIEW` | Reply 0–3 give total storage bytes low/high and file offset low/high. |
| `NEED_CURSOR` | Reply 0 gives required snapshot bytes. |
| `NEED_NUMBER` | Issue `K_FILE_ID` on the routed path of the existing profile, then retry. |
| `NEED_COMPLETION` | Lend an empty 72-byte completion slot. |
| `NEED_WAIT` | Wait for the identified armed request, then retry with a fresh translation. |
| `NEED_ZONE` | Supply complete Windows time zone records for the requested year. |
| `NEED_SEGMENT` | Reply 0 is the first short segment, counting from one. |
| `NEED_SECTOR` | Reply 0–2 give missing image offset low/high and byte count. |
| `STALE_IO` | Discard this retry. Its operation, owner, handle generation, serial or block no longer matches. |
| `BUSY` | Contention, stale grant, conflicting owner or migration in use. Recheck ownership before retrying. |
| `NO_ROOM` | Placement, generation, revision or decoding budget exhausted. Only placement budgets grow by relocation. |
| `BAD_RANGE`, `BAD_LAYOUT`, `UNSUPPORTED` | Reject invalid or overlapping spans, corrupt or stale state, or an unimplemented operation. Stop the integration on unsupported work. |

### Holds and relocation

The page service operations including `PIN_ISO` return status directly. `PIN_PAGE` takes the
file number, aligned 64-bit offset, access, meaningful prefix and previous address
in argument slots 0–4. A new pin uses previous address zero. Supply a fully
resident grant of 1–4096 bytes. Access 0 permits reading, 1 permits edits, 2
reports disk full on write, 3 reports device failure. The last two also allow a
null grant to record a provider refusal. A replacement for nonempty storage
requires a distinct mutable grant and the exact old address. Rust transfers
the resident prefix including dirty bytes. The old address is reusable only
after success. Sorted file and address indices are shared by all workers.

`PIN_INFO(number, offset)` gives ready bytes, dirty revision, address low/high,
capacity and access in reply 0–5. `RELEASE_PAGE(number, offset, revision, address)`
acknowledges that exact save and drops the hold. A stale revision or placement
returns `BUSY`. The keeper must serialize saving with concurrent writers or
snapshot the bytes and check the revision. Cuts clip ready prefixes. A removed
file's grants still require release. Closing a handle never evicts a grant.
Conflicting temporary loans and legacy save acknowledgements are refused.

For growth, quiesce publishers, leave one attachment on the source, and create
a fresh blank destination of equal or greater slot count with one attachment.
Pass the two sets of four leading words to `relocate`, source first. A successful
move rehashes numbers and sources, preserves slots, generations, open positions,
locks, named sections, views, search snapshots, revisions and page holds. External
storage stays put. The old kernel lifetime is invalid. Dispose that attachment and
owner, then publish the new placement. A failed move changes neither placement.
Relocation requires exclusive ownership of both allocations throughout the call
and matching guest pointer sizes. A mismatch returns `BAD_LAYOUT`.

### Guest calls

* `K_CREATE`, `K_CREATE2`, `K_REOPEN`, `K_DUP`, `K_CLOSE`, `K_TYPE`,
  `K_FILE_ID`. CreateFile2 reads the three flag DWORDs at offsets 4, 8 and 12
  of a 24/32-byte block. Duplicate uses the seven DuplicateHandle slots and
  writes a 4/8-byte HANDLE to argument 3. CLOSE_SOURCE keeps the same number
  with an output. With a null output it closes the source. A null output without
  CLOSE_SOURCE fails with error 6.
  The caller routes only local handles. File numbers are assigned at publication.
* `K_READ`, `K_WRITE`, `K_SIZE`, `K_SIZE_EX`, `K_SEEK`, `K_SEEK_EX`, `K_END`,
  `K_FLUSH`, `K_LOCK`, `K_UNLOCK`, `K_LOCK_EX`, `K_UNLOCK_EX`. The by-value
  LARGE_INTEGER in SetFilePointerEx uses slots 1 and 2 on x86 and both words of
  slot 1 on x64. OVERLAPPED is 20/32 bytes. Status and count use pointer width,
  offset starts at 8/16 and event at 16/24. Explicit transfers publish count,
  NTSTATUS and event DWORD in reply 0–2. Unbuffered overlapped completion returns
  false with 997, including status 0xc0000011 for EOF. See publication below.
* `K_FULL`, `K_CURRENT`, `K_CHDIR`, `K_MKDIR`, `K_RMDIR`, `K_MOVE`, `K_LINK`,
  `K_DELETE`, `K_LONG`, `K_SHORT`, `K_FINAL`, `K_ATTRIBUTES`, `K_ATTRIBUTES_EX`,
  `K_SET_ATTRIBUTES`, `K_COMPRESSED`. Move uses MoveFileEx argument order with
  flags 0–3 on one volume. Hard-link destination comes first. The short form
  preserves caller spelling like files.js. Explicit alias generation remains
  available through `MAKE_SHORT`. Final paths support DOS, NT and below-root forms.
  `K_FULL` writes a 4/8-byte file-part pointer into argument 3 when supplied,
  using the guest buffer base plus the byte offset, or zero for a trailing separator.
  `K_CHDIR` reports 2 for a missing leaf, 3 for a missing or non-directory
  ancestor and 267 for an existing file. The counted `ENTER_DIR` still reports
  `PATH_NOT_FOUND` for a missing leaf. Neither changes the directory on failure.
* `K_FIRST`, `K_FIRST_EX`, `K_NEXT`, `K_FIND_CLOSE` use WIN32_FIND_DATAA/W
  of 320/592 bytes. Lend an even-addressed snapshot until close. Each record
  has 40 bytes of attributes, times, size and tag, then two WORD unit counts
  for the long and alternate names, then both strings in UTF-16 without NULs.
  Next can change character width.
* `K_GET_TIME`, `K_SET_TIME`, `K_INFO`, `K_INFO_EX`, `K_SET_INFO`. The 52-byte
  handle record and query classes 0, 1, 2, 9, 10 and 11 follow filetime.js,
  including partial name bytes. Directory listings occupy the volume pool,
  shared across duplicates of one open description. A restart can reuse its
  allocation. The initial capture survives a short first result buffer.
  Set classes 0, 3, 4, 5, 6, 12, 21 and 22 cover basic
  information, rename, disposition, allocation, EOF, priority hint and extended
  flags. Rename name length starts at 8/16 and text at 12/20. A size change
  through information preserves the shared position. See POSIX limits below.
* `K_SECTION`, `K_OPEN_SECTION`, `K_MAP`, `K_MARK`, `K_FLUSH_VIEW`, `K_UNMAP`.
  Sections have per-handle grants. The last remaining section alias or view
  still prevents truncation. Map uses MapViewOfFileEx order. Keep the backing
  grant through unmap. The guest base must be 64 KiB aligned and match slot 5
  when the caller requests an address. Slot 4 and flush counts are guest SIZE_T.
  Both the result and reply words 0–1 give the guest base. Mark, flush and unmap
  take guest addresses. Rust checks guest overlaps separately from backing overlaps
  and translates interior offsets through the retained view after relocation.
  Above 16 MiB reserve another DWORD
  immediately following the view per started 128 KiB of excess for dirty bits.
  The entire grant must fit 0x7fffffff bytes. Report writes with `K_MARK`
  using address and byte count. The original `io` view limit is unchanged.
* `K_DRIVES`, `K_DRIVE_STRINGS`, `K_DRIVE_TYPE`, `K_SPACE`, `K_SPACE_EX`,
  `K_LABEL`, `K_DOS_QUERY`, `K_DOS_DEFINE`, `K_VOLUME_NAME`, `K_VOLUME_PATH`,
  `K_VOLUME_PATHS`, `K_VOLUME_INFO`, `K_HANDLE_VOLUME`, `K_VOLUME_FIRST`,
  `K_VOLUME_NEXT`, `K_VOLUME_CLOSE`, `K_HOST`, `K_HOST_EX` use the corresponding
  drives.js signatures. Volume cursors use the catalog's own number sequence.
  The handle form is wide. Optional scalar outputs are separate guest pointers.
* `K_INI_STRING`, `K_INI_NAMES`, `K_INI_SECTION`, `K_INI_INT`, `K_INI_WRITE`,
  `K_INI_REPLACE`, `K_INI_STRUCT`, `K_INI_PACK` use private profile argument
  order. Bare names resolve under C:\WINDOWS. Replace takes a double-NUL list.
  Binary lengths count bytes. New files can take a contiguous mutable grant
  up to 196612 bytes. On creation Rust publishes the number and holds each
  4 KiB piece. Existing files use the regular pin services.

## Wave 8 process and I/O contract

The frame, earlier opcodes and unscoped setup signatures are unchanged. The new
layout requires fresh placements and matching bytes for both widths. The older
counted interfaces take trusted internal tokens. Expose only the scoped thunk
when translating guest HANDLEs. A file number identifies the volume object,
a token identifies its current alias generation and a HANDLE belongs to a process.

### Identity and worker handoff

For each guest thread use
`openFileKernel(run, place, lifetime, pointerSize, processId, threadId)`.
The cold entry calls `bind_process(word, slots, local, ticket, lifetime, width, pid, tid)`.
Supply both nonzero DWORD identities and the explicit width, fixed for that PID.
Each worker owns a private attachment. The guest thread identity follows the
guest across executors. The lifetime still belongs to the attachment. Give a
thread one executor at a time. Use fresh IDs even when the kernel recycles names.

* The tree admits up to 256 simultaneous scoped processes. Retiring frees a slot.
  Unscoped attachments use slot zero and the earlier current-directory rules.
  A scoped process starts at the bound drive root with ANSI file APIs. Its
  directory hold follows the node through renames and prevents removal from
  another process. Renaming the held directory itself fails with sharing
  violation. File aliases, searches, section handles, volume cursors and
  guest view addresses are scoped. A duplicate shares its open description,
  position, directory snapshots and mode. Sharing, locks, named sections,
  sources, file IDs, backing grants and dirty revisions remain volume-wide.
* After `DRIVE_INIT`, `BIND_DRIVE` and mount setup, pass the exclusive catalog in
  `K_CATALOG` once to `K_ADOPT_DRIVE`. The catalog must contain the bound letter.
  Rust moves it into the tree and zeroes the original. Leave the slot empty on
  subsequent calls. A second external catalog is refused. Changes through
  `K_LABEL` and `K_DOS_DEFINE` and source insertions through `SOURCE_FILE` or
  `SOURCE_DIR` are visible to independent attachments under the volume lock.
  Source import retains its mount-time restriction of zero open high-water mark.
  Complete any unscoped volume cursors before adoption. Scoped volume searches
  need adoption. Lower-level catalog operations still address explicit loans.
* `K_DRAIN()` clears every retry owned by this PID and TID. Invoke it at thread
  exit. `K_RETIRE()` returns `BUSY` while the process has aliases, section
  handles, views, file searches or volume cursors. Success drops its directory hold and OEM
  selection and invalidates every attachment of that PID. They remain disposable.
  Detaching a worker alone preserves guest state. Relocation requires matching
  PIDs and widths and carries the process table, catalog and outstanding requests.
* Unit 1 uses CP1252 or CP437 for the file path, search and final-name calls.
  Unit 2 always means UTF-16LE. Drive, profile and section names retain their
  original conversions. Find snapshots keep UTF-16, so the consuming thread
  can change the output width or page between records.
* Scoped DuplicateHandle needs both current-process pseudo handles, zero
  inheritance and options 0–3. Supply null security and template pointers
  on scoped creation, and zero inheritance on OpenFileMapping.

### Handler map

Each row lists the callable methods and the corresponding opcodes in order.
A/W variants use the unit argument where both spellings exist. The earlier
guest-call section specifies record sizes, supported flags and output rules.
The map covers ordinary files and directories on this tree. An absent method
has no live entry. Unknown opcodes return `UNSUPPORTED` before dispatch.
The linker must reject unsupported input forms that have no frame representation.

| Win32 method | Thunk operation |
| --- | --- |
| SetFileApisToOEM, SetFileApisToANSI, AreFileApisANSI | `K_OEM`, `K_ANSI`, `K_IS_ANSI` |
| GetFullPathName, GetCurrentDirectory, SetCurrentDirectory | `K_FULL`, `K_CURRENT`, `K_CHDIR` |
| GetLongPathName, GetShortPathName, GetFinalPathNameByHandle | `K_LONG`, `K_SHORT`, `K_FINAL` |
| CreateDirectory, RemoveDirectory, DeleteFile | `K_MKDIR`, `K_RMDIR`, `K_DELETE` |
| MoveFile, MoveFileEx, CreateHardLink | `K_MOVE` with zero flags, `K_MOVE`, `K_LINK` |
| GetFileAttributes, GetFileAttributesEx, SetFileAttributes, GetCompressedFileSize | `K_ATTRIBUTES`, `K_ATTRIBUTES_EX`, `K_SET_ATTRIBUTES`, `K_COMPRESSED` |
| FindFirstFile, FindFirstFileEx, FindNextFile, FindClose | `K_FIRST`, `K_FIRST_EX`, `K_NEXT`, `K_FIND_CLOSE` |
| CreateFile, CreateFile2, ReOpenFile, DuplicateHandle, CloseHandle | `K_CREATE`, `K_CREATE2`, `K_REOPEN`, `K_DUP`, `K_CLOSE` |
| GetFileType, GetFileSize, GetFileSizeEx | `K_TYPE`, `K_SIZE`, `K_SIZE_EX` |
| SetFilePointer, SetFilePointerEx, SetEndOfFile, FlushFileBuffers | `K_SEEK`, `K_SEEK_EX`, `K_END`, `K_FLUSH` |
| LockFile, UnlockFile, LockFileEx, UnlockFileEx | `K_LOCK`, `K_UNLOCK`, `K_LOCK_EX`, `K_UNLOCK_EX` |
| ReadFile, WriteFile, ReadFileEx, WriteFileEx | `K_READ`, `K_WRITE`, `K_READ_EX`, `K_WRITE_EX` |
| ReadFileScatter, WriteFileGather | `K_SCATTER`, `K_GATHER` |
| CancelIo, CancelIoEx, GetOverlappedResult | `K_CANCEL`, `K_CANCEL_EX`, `K_RESULT` |
| SetFileCompletionNotificationModes | `K_MODES` |
| CreateIoCompletionPort association only | `K_PORT` after the kernel supplies the port |
| GetFileTime, SetFileTime | `K_GET_TIME`, `K_SET_TIME` |
| GetFileInformationByHandle, GetFileInformationByHandleEx, SetFileInformationByHandle | `K_INFO`, `K_INFO_EX`, `K_SET_INFO` |
| CreateFileMapping, OpenFileMapping | `K_SECTION`, `K_OPEN_SECTION` |
| MapViewOfFile, MapViewOfFileEx | `K_MAP` with zero requested address, `K_MAP` |
| FlushViewOfFile, UnmapViewOfFile | `K_FLUSH_VIEW`, `K_UNMAP` |
| GetLogicalDrives, GetLogicalDriveStrings, GetDriveType | `K_DRIVES`, `K_DRIVE_STRINGS`, `K_DRIVE_TYPE` |
| GetDiskFreeSpace, GetDiskFreeSpaceEx, SetVolumeLabel | `K_SPACE`, `K_SPACE_EX`, `K_LABEL` |
| QueryDosDevice, DefineDosDevice | `K_DOS_QUERY`, `K_DOS_DEFINE` |
| GetVolumeNameForVolumeMountPoint, GetVolumePathName, GetVolumePathNamesForVolumeName | `K_VOLUME_NAME`, `K_VOLUME_PATH`, `K_VOLUME_PATHS` |
| GetVolumeInformation, GetVolumeInformationByHandleW | `K_VOLUME_INFO`, `K_HANDLE_VOLUME` |
| FindFirstVolume, FindNextVolume, FindVolumeClose | `K_VOLUME_FIRST`, `K_VOLUME_NEXT`, `K_VOLUME_CLOSE` |
| GetComputerName, GetComputerNameEx | `K_HOST`, `K_HOST_EX` |
| GetPrivateProfileString, GetPrivateProfileSectionNames, GetPrivateProfileSection, GetPrivateProfileInt | `K_INI_STRING`, `K_INI_NAMES`, `K_INI_SECTION`, `K_INI_INT` |
| WritePrivateProfileString, WritePrivateProfileSection | `K_INI_WRITE`, `K_INI_REPLACE` |
| GetPrivateProfileStruct, WritePrivateProfileStruct | `K_INI_STRUCT`, `K_INI_PACK` |
| GetProfileString, GetProfileSection, GetProfileInt | `K_WIN_STRING`, `K_WIN_SECTION`, `K_WIN_INT` |
| WriteProfileString, WriteProfileSection | `K_WIN_WRITE`, `K_WIN_REPLACE` |

| Native method | Operation and scope |
| --- | --- |
| NtCreateFile, NtOpenFile | `NT_CREATE`, `NT_OPEN` with the native name layout below |
| NtQueryAttributesFile, NtQueryFullAttributesFile | `NT_BASIC` (40 bytes), `NT_NETWORK` (56 bytes) |
| NtDeleteFile | `NT_DELETE` by native name |
| NtQueryInformationFile | `NT_QUERY` classes 4, 5, 6, 7, 8, 9, 14, 16, 17, 18, 34, 35, 41 |
| NtSetInformationFile | `NT_SET` classes 4, 10, 13, 14, 16, 19, 20, 30, 39, 41, 43, 64, 65 |
| NtQueryDirectoryFile | `NT_DIRECTORY` classes 1, 2, 3, 12, 37, 38 |
| NtReadFile, NtWriteFile | `NT_READ`, `NT_WRITE` |
| NtFlushBuffersFile, NtClose | `NT_FLUSH` for files, `NT_CLOSE` for file, directory and section aliases |
| NtCancelIoFile, NtCancelIoFileEx | `NT_CANCEL`, `NT_CANCEL_EX` |
| NtQueryVolumeInformationFile | Counted media `VOLUME_QUERY` only, classes 1, 3, 4, 5, 7 |

### Native records

A native answer is unsigned NTSTATUS in `K_RETURN`. It preserves last error.
An IO_STATUS_BLOCK occupies two pointer-width words, zero extended. The
information field is at byte 4 or 8. Short queries report length mismatch.
Name and all-information queries can return a clipped record including an
odd final byte. A failing set leaves the block alone.

* Use unit 2 and a single span containing OBJECT_ATTRIBUTES (6 pointer widths),
  UNICODE_STRING (2 widths) and its counted text. The descriptor and nonempty
  text must lie after the header, disjoint, in either order. Put the virtual
  header address in the low/high words of `K_GRANT`, lengths zero, or leave
  zero for identity. Use argument 2 for open and argument 0 for name queries
  and deletion. Accepted names include `\??\C:\path`, `\GLOBAL??\` and
  `\DosDevices\` on the bound drive and names relative to a directory handle.
  OPEN_BY_FILE_ID takes eight bytes and a root file or directory handle.
* NtCreateFile uses slots 0–8 through CreateOptions. AllocationSize must be
  null. Reject EA input before framing. Options are limited to mask 0x20307f.
  Dispositions 0–5 are supersede, open, create, open-if, overwrite and
  overwrite-if. Information is 2 on creation, otherwise 0 for supersede,
  3 for overwrite and 1 for open. NtOpenFile uses the six declared arguments.
  Both require an issued HANDLE and a writable pointer-width destination.
* Set classes 10 and 65 accept a bare name with zero root. Classes 13 and 64
  and Win32 classes 4 and 21 use the same pending, on-close and POSIX state.
  DELETE with POSIX removes the name at the last alias of the requesting
  description. Other opens retain the detached spelling. ON_CLOSE changes
  the description's own delete flag. IGNORE_READONLY bypasses the file bit.
  Mapped names, current directories and nonempty directories remain protected.
* `NT_DIRECTORY` takes handle, event, optional counted UTF-16 mask bytes,
  guest block address, writable block, output, capacity, class and a pair
  (ReturnSingleEntry, RestartScan). The caller translates the UNICODE_STRING.
  Omit the mask to keep the previous one on restart. A separate pooled cursor
  follows the description through duplicates. No first match leaves the block
  untouched. Exhaustion writes a warning and zero bytes. An event is published
  only for a reported result. A directory APC is outside this frame.

### Completion, retry and shared backing

* Native transfers use declared slots 0–7. Slot 8 supplies the virtual block
  address in place of the unused Key. Win32 uses slot 7 for the virtual
  OVERLAPPED address. Zero means identity. Native synchronous offsets allow
  -2 for the shared position. Writes also accept -1 for EOF. An asynchronous
  native call needs an explicit offset. Ex transfers leave the position alone.
  `K_RESULT` reads Internal and InternalHigh. It supports success, EOF,
  cancelled, denied, disk full and a nonblocking pending poll (996).
* Scatter/gather uses the five Win32 arguments with null reserved pointer.
  Slot 1 contains 8 bytes per segment. Slot 5 lends one aligned 24-byte
  record per started 4096 bytes, at most 4096 records. Each record contains
  a guest-address pair followed by the four-word Cellar span. The last span
  covers exactly the tail. Virtual addresses must match the list. Both
  address spaces must be disjoint within the list. Every segment is checked
  against all frame loans, workspaces, page holds, cursors and views before
  transfer. Rust checks both address words. The JS handler reads the low one.
* `K_PORT(file, port, key)` records a vetted port number and pointer-width
  key on the handle. Zero unbinds. Native set class 30 takes the two fields
  at pointer stride. Slot 5 must repeat the port number validated by the kernel.
  `K_MODES(file, flags)`
  accumulates bits 0–1. Native class 41 accumulates bits 0–2. A successful
  ordinary overlapped call skips the port for bit 0. Pending completions,
  scatter and gather follow their own handler paths. Native disk transfers
  signal events and queue APCs as in files.js. A bound file refuses a native APC.
* Lend an aligned `COMPLETION_BYTES` slot via `K_GRANT` for scoped events,
  native events, ports or APCs. An optional slot also requests publication.
  Each outstanding call needs exclusive storage. Word 0 must be zero or the
  call returns `BUSY`. The 18 DWORDs are opcode, PID, TID, HANDLE, token,
  event, port, serial, key pair, routine pair, block pair, context pair,
  NTSTATUS and count. Zero event, port or routine means no such delivery.
  Rust commits the bytes, status and payload before an atomic SeqCst store of
  the opcode. Acquire word 0 before consumption and clear it atomically after
  consuming. The actual OS queue, wake and callback belong to the kernel.
* Optional `K_ARM(file, transferOpcode, virtualBlock)` reserves a request
  on a scoped alias. Put a fresh nonzero serial in `K_NEW` and the alias token
  in `K_EXPECT`. Repeat both on the transfer and every retry. A miss retains
  only numbers. Resupply every physical span. Keep the arguments stable.
  A different thread, opcode, block, generation or serial cannot complete it.
  `K_ABORT(file)` takes the same serial and token on the owning thread.
  CancelIo targets this thread. CancelIoEx matches any thread by block, or
  every request on that handle for null. Native cancellation also reports
  through its own block. A final answer disarms one request. Close disarms all. An aborted
  retry returns `STALE_IO` without publishing. JS disk calls ordinarily
  finish immediately, so only the no-request cancellation path has a JS oracle.
* `K_ALIAS_MAP` takes the map arguments, explicit guest base in slot 6,
  existing physical base in slot 7 and no grant. It joins a scoped view of
  the same file, offset, length and read-only or write-through protection,
  at most 16 MiB. No copy occurs. Different processes may reuse a virtual
  address. `K_MARK` marks every exact backing alias. `K_SETTLE(file, offset,
  count)` settles all dirty views in range, count zero through EOF. Separate
  backings become coherent at settlement. Scoped unmap returns the remaining
  backing holds in reply 0. Keep the physical grant until this reaches zero.

## Wave 9 namespace and owner lifetimes

`src/app.js` starts a machine below 0x2000 and removes ended machines from
`standing` in `retire`. In `kernel/internal/processes.js` the run counter
starts children at 0x2000, takes eight IDs at a time and assigns PID + 1 to
the initial thread. `system/process-directory.js` retains 1024 pages of 16
listings until run end. IDs are never reissued. A run can exceed 256 births.

The low half of `PROCESS_BUDGET` is the live process limit. The high half is
16385, covering all directory listings plus a separate initial machine. Each
tree records first admissions in a DWORD array. Its one-based ordinal shifted
left nine bits, OR the live slot 1–256, identifies every retained owner.
The history costs 65544 bytes including the count. The other new header word
is a monotone view serial. Each handle row adds one search generation word.
Relocation copies these fields. A fresh PID needs one history scan at bind.
Joining a live PID and verifying a call do not scan retired PIDs.

### Register once per executor

`openFileExecutor(run, place)` returns the placement, private registration,
`ticket`, sizes, constants, raw exports and the cold `dispose` method.

1. Call `attach(word, slots, local, ticket, lifetime, width, pid, tid)`
   (wasm `bind_executor`). Use fresh positive 31-bit lifetimes in increasing
   order per registration and unique across reused placements. Width must
   agree for the PID. A retired PID returns `BAD_LAYOUT`. Full live slots
   or exhausted history return `NO_ROOM`. Failed attachment consumes neither
   a slot nor a lifetime. A thread owns its private registration exclusively.
2. Link `thunk`, `transfer` and `relocate` directly. Keep each operation's
   lifetime and input generation across every retry. A missing generation
   on a handle, view or native root-directory call returns `STALE_IO`.
   A wrong generation follows invalid-handle or invalid-address semantics.
   The armed I/O rules above still apply. The original `openFileKernel`
   accepts a zero generation on ordinary synchronous calls for compatibility.
   Supply it on delayed work. HANDLE alone cannot identify its past owner.
3. Call `detach(word, slots, local, lifetime)` (wasm `unbind_process`) at
   worker handoff. This also works after retirement. Success restores the
   registration ticket. The old lifetime cannot call, detach or bind again.
   Both attach and detach return zero on success. Dispose returns the private
   placement after the worker stops. Neither detach nor dispose closes handles.
4. On thread exit issue `K_DRAIN` for that TID. On process exit stop dispatch,
   close aliases and searches, settle and unmap views, close sections and
   volume cursors, then issue `K_RETIRE` on each joined tree. A busy attempt
   leaves everything intact. Close the outstanding objects and retry. Success
   erases width, current directory and OEM flag, frees the slot and rejects
   calls from every old worker even after a new PID occupies that slot.

The kernel supplies numeric HANDLEs in `K_NEW`. Keep `K_TOKEN` from successful
opens, duplicates, first searches and maps in the kernel's object record.
Return it unchanged in `K_EXPECT`, including for close. Scoped section tokens
set bit 31 to distinguish them from file tokens. Search tokens advance by
4096 per reuse. Maps use a tree-wide increasing DWORD, including alias maps.
Exhaustion returns `NO_ROOM` before wrapping. Volume cursors already use
unique increasing catalog numbers. The linker resolves the object kind,
volume and PID before handing a frame to Rust. The trusted counted interfaces
keep their original token format and cannot use a bound session as a ticket.

### Additional operations

* `K_OPEN_ID(number, access, share, flags)` opens the owner by its existing
  volume number with a fresh position and OPEN_EXISTING checks. Reserve
  `K_NEW` as for create. `K_PATH_ID(number, output, capacity)` returns its
  long name relative to the root, in A or W units. Both reject absent IDs.
  These are internal calls. Native FILE_OPEN_BY_FILE_ID still takes the
  root handle and counted eight-byte identifier in OBJECT_ATTRIBUTES.
* `K_LONG` and `K_SHORT` expand and contract opted-in aliases component by
  component. Both keep separators and support in-place output. FindFirst
  matches either spelling once. The snapshot keeps the alternate spelling
  across renames. FindExInfoBasic suppresses the alternate field. JS supplies
  no aliases, so explicit aliases have directed expectations.
* The five `K_WIN_*` entries take the public GetProfile and WriteProfile
  argument order on C:\WINDOWS\win.ini. They share the private profile
  decoder, loans, A/W conversions, error handling and section rewrite path.
* For a mounted ISO, `K_READ` accepts sector runs in argument 5, the immutable
  index in 6 and an eight-byte final image length span in 8. Argument 7
  remains the guest OVERLAPPED address. All argument indices start at zero.
  With the index span absent the ordinary page path applies. `NEED_SECTOR`
  writes the missing image offset low and high and byte count in reply 0–2.
  Supply the bytes and retry the whole read. Even a gap in a later extent
  leaves the buffer, completion, count and position unchanged.
* `PIN_ISO(number, pageOffset, runs, index, imageLengthSpan)` stages one
  aligned file page into `K_GRANT`, at most 4096 bytes. Rust validates all
  extents needed for its stored prefix before copying, registers a read-only
  pin and returns zero directly. A short physical image gives `IO_DEVICE`
  for an incomplete page. Use `PIN_INFO` and `RELEASE_PAGE` as usual. Maps,
  native reads and copies consume these pins independently of any seek.
* `transfer` takes the source and destination four-word thunk prefixes, then
  number, flags, time pair and the four media request words. Both live
  registrations must name the same PID, TID and width. It locks both trees
  without waiting. Number zero with `SWITCH_DIR` uses absent A and counted
  DOS path B with the adopted target catalog. On success the old directory
  becomes inactive and the new tree takes the current OEM flag. Removing an
  inactive directory clears its remembered slot before reuse.
* Flags 0 and 1 retain the cross-drive move contract. `COPY_NEW` refuses an
  existing destination. `COPY_ACROSS` can overwrite a writable file and keeps
  its number. Both copy a single regular file on one or two trees and return
  the destination number. The source may be sealed. Use the move record,
  omitting C when the source has resident pins. D supplies exclusive output
  pages for this call only. Persist or register them before exposing the new
  contents to another reader. The copy preserves explicit attributes and
  nonzero modification time and uses the supplied stamp otherwise.

### Outside ownership

The scheduler owns the run's ID sequence, unique lifetimes, exit ordering
and serialization of a guest thread. The kernel owns HANDLE allocation,
thread errors, address translation, placement lifetimes and delivery of
events and completions. It must keep unrelated trees' grants disjoint.
The clock owner supplies Unix milliseconds in `K_STAMP` or the media time
pair and supplies timezone and year records. The mount owner supplies the
ordered source entries, store records, image identity, exact image length,
sector runs and immutable index storage. Cellar and the store owner provide
physical page lifetimes, writeback and dirty-revision acknowledgements.
Rust owns all namespace, process, cursor, view and open-description state
inside these placements. No runtime entry is enabled.

## Wave 10 live sources, catalogs and transfers

Rebuild both wasm modules together and start new trees with `tree_bytes`.
Version 0x465408 placements cannot be attached or relocated into this layout.
The media record, kernel frame, old entries and their argument orders stay the
same. Use the existing save records for cold import. No changes were made to
app.js, filesystem/module.js, process/session.js, the store or kernel registration.
All of the following live calls use raw wasm exports on a scoped attachment.

### Late mount delivery

`OPEN_HIGH` records the highest row used, including holes. `SOURCE_FILE`,
`SOURCE_DIR`, `WRITABLE_FILE`, `WRITABLE_DIR` and `LOAD_IDS` still belong to
initialization. Closing every handle does not reopen initialization.

For a source arriving after app setup or after a session resumes, use
`mount(word, slots, local, lifetime, serial, op, layer, hidden, msLo, msHi,
recordLo, recordHi, MEDIA_BYTES, ready)`. Supply a nonzero, increasing
delivery number per tree across all executors. The same delivery can retry
after a shortage or contention. A completed delivery consumes its serial even
on a skip. Old serials return `STALE_IO`. The unsequenced media operations
also accept these opcodes for a single serialized importer.

* `LATE_FILE` and `LATE_DIR` take the source fields above. Send entries
  from higher to lower priority. A writable name, earlier source, ancestor
  file or tombstone wins. Return 0 for skipped, 1 for inserted. The two
  passes check the path, free slots and pool before installing ancestors.
  A detached open at a missing component blocks insertion. Other handles,
  even on the same drive, retain their generation, number, offsets and shares.
* `LATE_REPLACE` explicitly refreshes one file at its original source key.
  C is exactly two DWORDs, observed layer and file ID (zero if unassigned).
  The new layer must be greater. Preserve the number. Return 0 for an
  identical publication, `STALE_IO` for a different identity, 32 negated
  for denied delete sharing and `BUSY` for other live references, mappings
  or resident pages. Edited, linked, pending and writable files are excluded.
  Drain pending provider reads before replacing a backing. A lease number
  alone cannot prove which backing supplied the bytes.

This sequence is an incremental merge. JS mount rebuilds an overlay from the
supplied source and retained writable store. Removing names omitted from a
replacement list, changing media geometry and switching a whole drive still
require an external quiescent handoff. No prefix of an already accepted list
is rolled back when a later delivery fails.

### Multiple volumes and thread calls

Adopt each local catalog, choose one authority, and use scoped `transfer`
with number zero and `SYNC_DRIVES`. A is eight bytes with the two current
`K_DRIVE_REV` results in source and destination order. Omit B through OUT.
The authority appends the peer's letter once, checks shared geometry, then
publishes mount order, labels, DOS definitions and the issuing process's OEM
mode to that peer. The two trees keep separate cursors and directories.
Reordering with an open peer cursor returns `BUSY`. Success returns 1 and
advances both revisions. A stale pair cannot publish. Successful `K_LABEL`
and `K_DOS_DEFINE` on an adopted table advance its revision. Serialize
mutations on the authority, then sync each peer before exposing the change.
Use `SWITCH_DIR` for the process's current directory. OEM changes require
explicit propagation even when the catalog revision has not changed.

* `K_ROUTE(path, profile)` returns the mounted uppercase letter as a DWORD.
  Use the active attachment for relative names. Flag 1 routes a bare profile
  name to C. Missing drives return 0 and error 15. Use the indicated tree
  for a subsequent local operation. `K_MOUNT_SET` and `K_MOUNT_DELETE`
  give the handler refusals. `NT_VOLUME` uses NtQueryVolumeInformationFile
  argument order and guest pointer size. It returns NTSTATUS, including
  short output and partial labels, without changing LastError.
* `K_STREAM_FIRST` uses FindFirstStreamW slots, including level and flags
  zero and a 600-byte WIN32_FIND_STREAM_DATA. It reserves K_NEW from the
  search column and returns a generation. The only stream is ::$DATA.
  `K_STREAM_NEXT` gives EOF for a live search. Release with `K_FIND_CLOSE`.
* `K_BINARY` uses GetBinaryTypeA/W slots and the numbered file's resident
  pages. Supply `K_FILE_ID` on a `NEED_NUMBER` miss. DOS, NE and PE headers
  are read separately, including a PE prefix across a page boundary. A DLL
  or unknown non-COM image returns 0 and error 193.
* `K_TEMP_PATH` and `K_TEMP_NAME` use GetTempPath and GetTempFileName slots.
  Slot 7 zero selects C:\WINDOWS\TEMP\. For a process with an environment,
  set slot 7 to one and supply current TMP, TEMP, USERPROFILE as optional
  UTF-16 strings in slots 4–6. Rust selects the first nonempty value, then
  the Windows directory. Route to the selected drive. W clears up to 32767
  units for GetTempPath. A nonzero low WORD produces a name alone. Zero
  advances a per-process counter and reserves the file. `SYNC_DRIVES`
  reconciles counters by maximum. Serializing temp calls across trees and
  syncing before switching drives is required for process-wide numbering.
* `K_FROM_DOS`, `K_TO_DOS`, `K_FROM_SYSTEM`, `K_TO_SYSTEM`, `K_LOCAL_FILE`
  (both directions), `K_COMPARE_TIME`, `K_ZONE_LOCAL`, `K_ZONE_UTC`,
  `K_UTC_ZONE`, `K_UTC_DYNAMIC`, `K_DYNAMIC_LOCAL`, `K_DYNAMIC_UTC`,
  `K_ZONE_YEAR` and `K_ZONE_ENUM` use the corresponding API slots. Local
  FILETIME and comparison accept identical pointers. `K_SET_CLOCK` covers
  both refused setters. The machine is UTC. Enum takes the current year in
  slot 2 and returns the error directly. Missing dynamic data reports
  `NEED_ZONE` with opcode and year in reply 0–1. Retry with complete
  `ZONE_ROW` records in K_GRANT, including adjacent years for conversion.
  A supplied empty set means no matching rules. The two current-zone
  queries return 0xffffffff on a null output and set error 87.
* Profile reads under denied sharing can still return the requested
  default with LastError 32. Section failures leave the output alone.
  Integer conversion rounds decimal digits to binary64 precision before
  reduction to a DWORD. The media entry retains its separate error return.
* `K_READ_EX` can borrow the same ISO runs, immutable index and image length
  as `K_READ` in slots 5, 6 and 8. Supply the guest OVERLAPPED address in
  slot 7 and grant a completion packet for an APC. A missing extent writes
  only the sector request. A successful Ex read leaves the file position alone.
* `PIN_PAGE` and `PIN_ISO` accept a tree-wide increasing lease in K_NEW.
  K_EXPECT is zero on insertion, the previous lease on replacement or
  release. `PIN_INFO` publishes a nonzero lease in K_TOKEN. Revision and
  physical-address checks on release still apply. Zero retains the old
  unleased contract. Reusing an address does not revive an old lease.
* `PENDING_BUDGET` packs requests per alias in the high half (8), words
  per request in the low half (5). Use increasing serials per alias. Live
  virtual blocks on one alias must be disjoint. With a pending Internal,
  blocking `K_RESULT`, K_NEW serial, K_EXPECT token and virtual block in
  slot 7 return `NEED_WAIT`. Reply holds PID, issuing TID, serial, transfer
  opcode and block pair. The scheduler retries after the block changes.
* `K_CANCEL_PACKET(file, translatedBlock, virtualBlock, routine)` cancels
  one armed Win32 request by token and serial. Supply the original routine
  for Ex, zero otherwise. A busy or missing packet retains the request.
  Success stores STATUS_CANCELLED and zero count, disarms the request and
  releases a packet to the issuing TID. Ordinary CancelIo and CancelIoEx
  retain their direct disarm semantics. Do not disarm first when a packet
  is required.

### Bounded CopyFile and CopyFileEx

The existing one-shot `COPY_NEW` and `COPY_ACROSS` retain the 4096-loan
limit. For a dense file beyond 16 MiB or for progress, use scoped `transfer`
with the source ID as number, a step opcode as flags and a stable timestamp.
Both attachments must have the same PID, TID and guest width. One stream
occupies a pair of trees or one tree for a local copy. Detach and reattach
may change the executor and lifetime. Keep the logical owner. Retirement,
relocation, conflicting data changes and removal are blocked during a copy.

Use the 96-byte media record. E is an aligned 32-byte reply. OUT is an
aligned **input** of `COPY_BYTES` (44), eleven DWORDs in this order.

| Words | Meaning |
|---|---|
| 0–2 | `COPY_VERSION`, increasing nonzero serial fresh on both trees, `COPY_NEW` or `COPY_ACROSS` |
| 3–6 | Destination ID, durable prefix low/high, staging receipt |
| 7 | Zero except for the positive Win32 code on `COPY_FAIL` |
| 8–10 | PID, TID and source ID |

Use the extended OUT of `COPY_API_BYTES` (80) for live CopyFileEx.
Keep words 0–10 as above. Word 11 receives the BOOL. Words 12–15 are a
four-byte LastError span, 16–19 an optional four-byte cancel flag span.
An incomplete cell returns `NEED_ARGUMENT` without changing E. Cells must
be disjoint from each other, both owners, all media fields and nested
page loans. Rust writes BOOL and LastError on a guest failure at begin
or on retirement. Intermediate progress, service misses and failed stages
leave both alone. Use `COPY_POLL` after begin and each commit, including
quiet mode. A set flag performs `COPY_CANCEL` before callback delivery.
A clear or absent flag reports progress. Poll requires the extended form.

E returns destination ID, serial, committed bytes low/high, total low/high,
receipt and flags (1 staged, 2 quiet, 4 delete permitted). Nonterminal
success returns the positive destination ID. The two file IDs may coincide
on different volumes. Identify a draft by both trees, owner, serial, IDs,
offset and receipt. No host address is retained between steps.

1. `COPY_BEGIN` takes counted volume-relative names in A and B, no C or D,
   control words 3–7 zero. It checks sharing and identity before creating or
   emptying the destination. An existing destination retains its ID. Repeating
   the same begin returns progress without truncating again. Report stream
   switch (reason 1) once. All subsequent steps omit A and B.
2. `COPY_STAGE` borrows at most 256 sorted 4 KiB loans each in C and D,
   covering the next `COPY_CHUNK` (1 MiB) or tail, keyed by absolute file
   offset. Omit resident source pins from C. Holes produce zeroes. D holds
   an exclusive draft. Preflight the entire chunk before copying. A page
   miss writes E words 1–7 with file ID, page pair, readable prefix, required
   room and chunk start pair. A failed loan returns -112 or -1117. Retry
   without advancing. Successful staging issues a new receipt.
3. Persist that draft externally. With C and D absent, `COPY_COMMIT` accepts
   the current receipt once and publishes the durable prefix. Only now report
   chunk finished (reason 0), including the tail. `COPY_RETRY` abandons an
   unacknowledged draft and leaves the prefix intact. Discard its bytes
   externally. A new stage changes the receipt. Stale commits return
   `STALE_IO`. `COPY_STATUS` recovers the cursor and receipt by identity.
   `COPY_QUIET` suppresses further callbacks. Check cancellation even then.
4. With C and D absent, `COPY_FINISH` requires all bytes committed, applies
   attributes and modification time and retires the stream. `COPY_STOP`
   keeps the prefix. `COPY_CANCEL` removes the target when delete sharing
   allowed the DELETE open. Both retire with -1235. `COPY_FAIL` with 112
   follows cancel cleanup, with 1117 keeps the prefix. These terminal errors
   publish E and retire, unlike a failed stage. Repeated retirement is stale.
   The extended form publishes 1 and 0 on finish, 0 and positive error on
   terminal failure. The shorter form only provides the numeric result.

## Gate

`runtime.itest.js` is the separate wave 10 gate. Regenerate both byte
modules centrally. Run this gate alone with the same preload and memory64
support as wave 9. It uses real Cellar memory32 and memory64, including a
page crossing 4 GiB, high frames and high output. It compares a seeded dense
copy with CopyFileExW through the filesystem and page file, including the
progress sequence, a late injected DISK_FULL, retry, quiet, stop and both
delete-sharing outcomes. Other sequences cover remounts with open handles,
catalog propagation, volume records, ISO completion, profile errors and
rewrites, clocks, stream search, binary headers, temp files, leases,
contention and executor changes. Numeric provider
and scheduler protocols have directed byte checks. Two mutation targets
are dropping receipt equality on commit and routing cancellation completion
to the cancelling TID. The stale commit and packet assertions should fail.

`owners.itest.js` is the separate wave 9 gate. Regenerate both byte modules
centrally before running it alone with the workspace preload, shared memory64,
worker threads and test concurrency one. The digest guard rejects old bytes.
Two seeds cover each guest/backing byte-width pair 4/4, 8/8, 4/8 and 8/4.
The memory64 cases address frames and retained data above 4 GiB and the
8/8 buffer straddles the boundary. The oracle uses two kernel HANDLE tables,
kernel32 files, drives, filetime, mapping and profile handlers, createVolume and an actual
split-extent ISO mounted through the filesystem module. Directed cases check
refusals twice against both trees, local workspaces and the full data arena.
The churn phase uses createProcessTable to fill 256 live slots, retry after
retirement and run another 4096 owners reusing HANDLE 64. Workers receive one
command at a time. This source snapshot has no local execution result.

Two negative controls for the central runner are to ignore the first vacant
slot in `attach_process` (the pending process still gets `NO_ROOM`) and to
change the first `disc_read` in `disc_slice` to writing mode (the first
extent changes guest bytes before the second extent requests a sector).

`process.itest.js` is the separate wave 8 gate. It needs the workspace preload,
Node workers, shared memory64 and regenerated files bytes. Use the same serial
reservation as the earlier gates. The two workers are participants in a single
test. Commands cross the worker boundary one at a time on the same frame.
Two seeds each exercise x86 on memory32, x64 on memory64 and x86 on memory64.
The x64 transfer crosses 4 GiB, the nested native pointers have nonzero high
words and the mixed-width backing sits above 4 GiB.

The JS oracle and Rust operate on separate ranges of the same Cellar run.
The oracle uses createFilesystemModule, createVolume and the actual file,
threading, drive, mapping, notification and completion-port handlers.
The seeded transitions compare return values, last error, guest bytes,
positions and stored bytes. Directed cases cover native records and cursor
continuation through a duplicate, callback arguments, queue delivery, shared
views, cross-process isolation, stale generations and cancellation. Service
refusals are repeated with snapshots of placement, private scratch, frame,
guest buffers and retained backing. Alias ownership, retirement and cancelled
preflight retries are Rust contract checks. Earlier gates remain separate.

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

`kernel.itest.js` is the separate wave 7 gate. Use the same preload and serial
runner with that filename after regenerating the files part. It needs real Cellar
memory32 and memory64, 64 MiB hot storage, five thread slots, Node workers and a
4 GiB reservation on each wide run. The x64 data buffer straddles 4 GiB and the
frame, OVERLAPPED, count and error lie above it. The x86 guest runs on both
widths. On memory64 its whole primary region lies above 4 GiB and even the low
backing word differs from the guest address. The two workers are part of one
test. They remain attached between messages and take turns seeking and reading
on duplicate handles. Two seeds per combination use the real filesystem, VFS,
file, drive, mapping, profile, completion and file-time handlers. The program
injects two asynchronous block misses, grows a sparse file across 4 GiB,
relocates a live mapping, reuses names, reopens written bytes and checks the
extra watch word past 16 MiB. The large view checks JS file bytes directly.
The other mapping uses the JS mapping handlers. Guest addresses in the oracle
are relative to its byte array. Pointer-valued answers are rebased for the
same-width runs. The mixed run uses the oracle addresses directly and also
rebases a buffer so its last byte is exactly 0xffffffff. Four-byte
pointer stores have guard bytes on both sides. Both volumes start with the nine
machine directories prepared by createFileFunctions for this host. Creating
`C:\WINDOWS` again must fail with 183. Sparse observers share read, write and delete.
Refusals are repeated with snapshots of the frame, guest, storage, tree and work.
The test never activates the runtime. Generated bytes are intentionally external
to this step. No local execution or mutation run was performed for wave 7.

Two independent mutations for the central runner, regenerating bytes each time

* In `paged_transfer`, make the write to `POSITION_AT` unconditional. The
  current-position query after the second explicit read should return zero.
  The mutant advances it to 4 GiB plus 4096.
* In `pin_call`, replace `ready.max(old)` with `ready` after copying the held
  prefix. The retried write at byte 4093 should finish. The mutant requests
  the first page again, even though its bytes moved to the new grant.

Two further mutations for the guest ABI review

* In `drive_route`, remove the `op == ENTER_DIR()` condition on `at == NOT_FOUND()`.
  The A/W missing leaf checks for `C:\NOWHERE` should see 3 instead of 2.
* In `put_pointer`, always call `put_quad(at, value)`. The first x86 duplicate
  should overwrite the 0xa7 guard at MORE + 4, including on memory64.

## НЕ НАПИСАНО

### Remaining method checklist

Use the wave 7–10 tables for implemented entries and their limits. These
are the remaining handler families and differences relevant to activation.

| Area | Remaining work |
|---|---|
| files.js | SearchPathA/W and OpenFile search order, system program and library redirection, host file devices, pipe and console paths, inherited handles, ReadDirectoryChangesW watches and wakeups |
| Namespace | CreateSymbolicLink privilege and relative target policy, ReplaceFile backup sequence, MoveFileWithProgress callbacks, delayed reboot moves and durable cross-volume directory changes |
| CopyFile and CopyFileEx | Guest callback HANDLEs and invocation, scheduling polls, resolving final reparse names, simultaneous copies sharing a tree, partial writes inside one failed chunk, external draft persistence and recovery |
| Native file and device calls | NtLockFile and NtUnlockFile wait semantics, NtSetEaFile, NtQueryEaFile, NtFsControlFile, NtDeviceIoControlFile and DeviceIoControl dispatch beyond the existing record operations |
| Pending I/O | Actual waits and kernel delivery, bulk cancellation packets, native cancellation APCs, closing or draining a thread with outstanding completion delivery |
| mapping.js | NtCreateSection, NtOpenSection, NtQuerySection, NtMapViewOfSection, NtUnmapViewOfSection, anonymous mappings and MapViewOfFile3 / UnmapViewOfFile2 extended options |
| drives.js | Mount manager device buffers, live removal, routing between trees and automatic distribution of label, DOS, OEM and temp changes |
| profile.js and filetime.js | Registry mapping, host year table import, independent creation and access times, remaining information classes |
| ISO and VFS | Physical loans, keeper wakeups, image identity, whole-overlay replacement, cross-run change replay and unsupported name and size limits below |

### Integration limits

* Activation, run reporting, guest trap registration and the linker that translates
  guest pages into resident spans, supplies the thread error cell, reserves HANDLEs
  and services misses. Each span must be contiguous. Arbitrary split physical
  frames for one pointer, guard/access faults and configurable code pages are absent.
  The caller must enforce pointer permissions and invalidate changed guest code.
  Process setup must propagate pointerSize to every attachment and supply guest
  buffer and view addresses for nonidentity translations. Guest virtual-address
  reservation and write-watch delivery are external. Legacy token interfaces
  have no process identity. Only scoped thunks enforce process ownership.
* Inputs beyond 32,767 units, either matcher operand beyond 4,096 units, and more than
  32,768 directory-tail units across drives (`NO_ROOM`). Shell MAX_PATH rules still apply.
* Automatic dispatch from a run's drive number to its tree, broadcasting
  process settings to inactive trees outside an explicit drive switch,
  preservation of a deleted inactive directory's spelling,
  remote shares and cross-drive reparse traversal. Current slots track the
  directory node and use its stored display spelling. `ENTER_DIR` alone cannot
  release a different tree's hold. Use the pair operation for a drive change.
* Session store import/export, durable tombstones, link and point record serialization,
  automatic copy-up of lower bytes, crash recovery and pool reclamation.
  `SAVE_IDS` only saves numbers, the counter and explicit attributes. Mounting
  sources assumes ordered, normalized input. Case collisions within a writable
  store reuse one node. Alias generation is opt-in and does not model an OEM
  code page or NTFS hash suffix. Handle reopening by number uses the owner name.
* Directory watches, allocation of search storage and automatic growth while
  workers are active. Growth requires a second placement and a quiet handoff.
  The 12-bit alias index still limits each handle column to 4096. `LIST` needs
  the whole result. `DIR_INFO` defers capture on a short
  first buffer and resolves the captured child name under the current folder.
  A renamed link follows older names in the order used to choose the next owner.
  A source name's hidden flag stays with that name. Explicit attributes follow
  the file. Identity spelling can differ after a parent directory moves.
  Reparse storage lacks GUID policy, link privileges and FSCTL-specific overflow
  and error conversion. Through a final directory link Rust holds the reached
  directory. JS can also retain the spelling of the link itself.
* `STANDARD_INFO` and `TAG_INFO` retain the live link count, pending state and
  reparse tag. `K_INFO_EX` deliberately follows the shallow JS handler with one
  link and zero pending and tag bytes. Both directory entries resolve a captured
  child's number by its name when emitting a record. A name reused between
  capture and emission can therefore have the replacement's number.
* Integration with the global kernel HANDLE allocator, cross-process duplication,
  inheritance, protection from close and forced process teardown. The scheduler
  must drain threads, close objects and retire each PID. PID history lasts
  for the volume lifetime. No sharing with JS opens or separate trees.
* Security descriptors, EA buffers, allocation hints, alternate streams, devices,
  pipes, consoles, nonlocal native names, native reparse traversal at the last
  component, creating untrimmed native names, native rename with a root or a
  path, native link information, native directory APCs and other information
  classes. The original handler accepts some options that Rust refuses.
  Native records use the tree's stored spelling. Handles retain DWORD values
  in pointer-sized fields. Pending deletion uses the node. POSIX combined with
  existing pending or on-close state and I/O on detached native objects remain
  incomplete. POSIX close can return `UNSUPPORTED` if a new hold prevents unlink.
  Moving or explicitly unlinking a pending name returns `UNSUPPORTED`, as do lock
  and detached-name snapshots over 260 units. Re-creation under moved ancestors is
  outside the differential contract. Positioning uses exact 64-bit integers.
  JS loses precision beyond its safe integer range. A positive seek overflowing u64
  returns `UNSUPPORTED`.
* Cellar keeper lookup, acquiring and releasing the physical pins, eviction, cache-miss driving,
  grouping 4 KiB loans into the page file's 1 MiB pieces, persistence of size
  changes and dirty data. The revision is a save acknowledgement guard. It does
  not certify the provenance of a loan. Rust holds a reservation on the supplied
  range until release. The provider still owns its physical lifetime. Flat-only writes remain
  synchronous loans without revision tracking. Guest spans are contiguous and
  limited to 0x7fffffff bytes. The kernel still owns actual port allocation,
  queue storage and dequeue, event state, APC dispatch and waits. Blocking
  GetOverlappedResult without an armed identity and unknown statuses are refused.
  A miss does not park a guest or reserve its position. The caller must
  resupply the original Ex routine and status block on a cancellation packet.
  The dispatcher must order retries on a shared description. FlushFileBuffers
  acknowledges a file handle as in JS. Durable flush is a separate keeper operation.
* Anonymous sections, global named objects and collisions with other object types,
  SEC_IMAGE, native section calls, placeholder replacement, virtual address
  allocation, protection changes, write-watch wiring, lazy frame mapping, turn
  scheduling and cross-process teardown. Named sections are volume-local,
  case-sensitive, with a simple Local prefix. Only exact scoped aliases share
  physical storage. Partial backing overlap, mixed protections, private aliases
  and exact aliases above 16 MiB are refused. Ordinary maps copy into a pin.
  It settles by 4 KiB page instead of grouping comparisons in
  64 KiB pieces. JS write-back is incremental. Here a later shortage commits
  no earlier pages. The integrating caller must report any error returned by
  implicit settlement. Unrelated trees have independent address spaces.
* Host image selection, supplying final image length and larger work grants,
  sector cache fills and ownership of the index. The caller ties the actual
  image to the immutable index. No UDF or Rock Ridge interpretation.
  Streaming excludes hard links, writable mapped sources, mapped destinations,
  delete-on-close references and pending names. Writes through another
  alias during the stream are blocked. The JS opens can admit those writes.
  Retiring a cancelled draft may require releasing destination pins first.
  Only committed whole chunks and the committed final tail are visible.
* Profile registry redirection, process code
  pages and encoding history after deletion. Profile input fits 196612 bytes
  and 65536 decoded UTF-16 units, sections and keys 4096 each, E 131072 bytes.
  Rewrites beyond the decode budget return `NO_ROOM` before storing. Case comparison
  lacks contextual lowercase rules. The lower-level media call has one error
  return even when a default was copied.
* Host time-zone database and population of year records, clock privileges,
  separate creation and access times, detached streams,
  pipe records, snapshot storage and cursor lifetime in the kernel handle table.
* Volume cursors still have a 32-entry catalog. Some lower-level calls require
  supplied stat results. Unbound trees need the handle's drive in B. The
  pair operation synchronizes two owned catalogs under both locks. Sharing
  one external catalog still requires a common lock. Temp names require
  canonical local paths and preexisting machine directories.
