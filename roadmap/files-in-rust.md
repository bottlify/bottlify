# Files in Rust: how they are joined

Status: a plan, 2027-01-01, no code yet. `layers/filesystem/files-rust` is written and gated against the
JavaScript, and nothing calls it. What was not measured is marked so.

**What it is for.** A file's name, its open and its bytes are answered where the program asks, on any
executor, with no wait for the engine's thread and no object made. Today every such call of another
executor stands until the process's thread answers it.

**What is to be had, by what is known.** Crysis, 200 s: 5,599 `fopen`, of which 4,421 are of files that are
not there. In an earlier run `fopen` cost the second executor 0.7 s, some 150 us each: nearly all is the
wait, as the same call takes 9 to 17 us on one executor. `fread` cost 3.1 s there, before the guest's
window of 256 KB; what is left of it is **not measured**. So for Crysis the names alone are worth under one
part in two hundred of the time. Nobody should expect a frame rate of this; what it gives is the
hitches of loading, no garbage, and an executor's loop that need not leave wasm for a file.

## Who owns what

| State | Today | After |
| --- | --- | --- |
| a path: its drive, steps, device names, masks | `filesystem/internal/paths.js`, on each process's thread | the `path` entry |
| the names: folders, sizes, times, attributes, numbers, links, reparse points | `internal/tree.js`, JavaScript objects of the run's thread; another process asks over `volume-link.js` | the shared tree, one a drive |
| what the bundle or the session has of a file, and where the writable layer keeps it | `tree.js` over `union-source.js`, `session-source.js`, `page-file.js` | **stays**: a store of bytes, told a number and a key, which knows no folders |
| the files that stand for the engine's libraries and programs | `withSystemLibraries` (`files.js`), laid over every answer | entries of the tree, of a source of their own; their bytes stay |
| opens, sharing, pending deletes | `internal/handles.js`, `shared-sharing.js` (words already) | the tree's opens |
| a HANDLE's number, its kind, inheritance, protection | `kernel/internal/handles.js` | **stays** the kernel's; its row holds the open's token |
| the file pointer | the open's JavaScript object, or the guest's row while that has it (`file-rows.js`) | the open in the tree, or the guest's row by the same loan |
| byte-range locks, mapped views, their dirty pages | `files.js`, `mapping.js` | the tree, by page loans |
| watches of a folder, pipes, consoles, devices | `vfs.js`, `files.js`, `changes.js` | **stay**; the tree tells them what changed |

One owner at every step: a part moves with all its writers, and the JavaScript it replaces goes to the
tests in the same change. One key, `files: 'rust'`, for a run as a whole, off until the list under
[What is missing](#what-is-missing) has nothing a program of ours meets; then the old way leaves.

## What the guest's own code reads

- `file-guest.js` (`ReadFile`, `SetFilePointer`, `SetFilePointerEx`, `GetFileSize`, `GetFileSizeEx`) reads the
  handle's word and a row: pointer, window, the file's size. It stays as it is: a near read costs less
  than any call into wasm. The row is filled from, and given back to, the tree's open.
- The C runtime's streams (`stream-rows.js`) the same, over the same windows.
- Both trust a window while **the file's change word** stands (`change-words.js`). Every write, cut, move and
  delete in Rust has to raise it in each process that lends such words. The module has a revision a page
  and no such word: **this is missing, and nothing may be joined without it.**
- The guest does not read the tree: it is under a lock, and a walk of names is no work for guest code.

## What is missing

Before the first part:

1. **Memory.** A tree for 4,096 names takes 15.1 MiB, for 16,384 25.6, for 32,768 39.7, and each thread that
   joins 1.15 MiB more: 1.3 to 3.9 KB a name, as each has room for 255 letters and its share of the pages.
   Names go to the pool, and the tables of pages and opens grow as they are used. Aim: 200 bytes a name
   and 128 KB a thread. How many names our games have is **not measured**.
2. **The change words**, as above.
3. **Growth.** A full tree says `NO_ROOM` and moves only with every other thread gone. It has to take
   another piece of memory as it stands.
4. **The lock.** Each call takes the one lock of its volume, and a thread lost inside it ends the run.
   Cellar's owned lock says whose it is and is broken when its thread is gone; what is half done then
   has to be undone or told. What the lock costs four executors at once is **not measured**.
5. **Names that are not in a source's list**: the engine's libraries (`System32`, `SysWOW64`, the places
   `homeOf` names), a mount that comes late, a session's file brought as it is first read.
6. **Deletes kept over a run.** The module saves numbers and attributes, and no tombstones, links or
   reparse points: a bottle opened again would have its deleted files back.

Before the later parts: watches woken by a change, `CreateSymbolicLink`'s rights, `ReplaceFile`'s backup, an
open handed to another process, the keeper that brings a page and takes a written one. The module's README
has the whole list. Its families of no weight in play (profiles, ISO, time, drives) are joined last.

## How an executor comes to it

A module is a thread's: 274 KB of wasm, compiled in 1 to 2 ms in node, made once a worker, with its place
from `run.place`. A call of the program's reaches it as a wait reaches the scheduler: the trap's function of
cork asks a table, by the trap's number, for a function of Rust, `thunk` here
([wasm-to-wasm.md](wasm-to-wasm.md), [executor-loop.md](executor-loop.md)). That table is the translator's
to make and the kernel's to share, and is wanted by both for waits. **Until it stands the first two parts
run on the process's thread alone**, called by the handlers there are: right, and no faster for another
executor.

`thunk` takes each pointer as a place in memory with how much of it lies there. Who makes those from a
guest's pointers, with a page that is away or closed, is one piece of code for all such calls and not
each layer's.

What Rust cannot answer it says with a name (`NEED_PAGE`, `NEED_HANDLE`, `BUSY`) and nothing changed. `BUSY`
is asked again; the rest is answered by the process's thread as any call is, and counted in the report.

## Parts, each with its gate

1. **The path, and whether there is a file.** The tree is the one list of names of a run: `tree.js` keeps
   bytes and asks it, `volume-link.js` carries no more `stat` and `list`, every process's thread reads the
   same words. Joined: `GetFileAttributes`, `GetFileAttributesEx`, `FindFirstFile` and its kin, an open that
   finds nothing. Measured in node over 5,000 files: the tree says a name is not there in 0.6 to 0.8 us and
   tells of one that is in 0.9 to 1.2. `GetFileAttributesA` is 6 to 8 us today on one executor, most of
   it the way to the host and back.
   *Gate:* seeded programs of makes, deletes, moves, links, attributes and looks, two processes at once, on the
   JavaScript and on Rust: every answer, code and listing. The filesystem's own tests run on both.
2. **Opens, sharing, the pointer and the locks.** The kernel's row holds the token. Here the guest's rows
   take their pointer from Rust and give it back.
   *Gate:* `file-guest` and `stream-guest` programs, with opens of two processes that refuse each other.
3. **An executor answers by itself** what parts 1 and 2 answer. Worth all the seconds above.
   *Gate:* the same programs on one, two and four executors, the same exit code; the number of calls that
   still cross, held by the test.
4. **Bytes:** a read of what lies in memory, then writes, then mapped views, over pages lent by the page
   file and the bundle's cache. Nothing is copied to a second place.
   *Gate:* reads and writes at random across blocks that are away, a full disk, a view and a handle on
   one file.
5. The rest by family, each when its list of missing things is empty.

## Whose files

- Files: `filesystem/*`, `files-rust/*`, `kernel32/files.js`, `file-rows.js`, `file-guest.js`, `mapping.js`.
- Kernel: the handle table, and a wait for a file's event or port.
- Translator: the table of traps, and the pointers of a guest made into places.
- Cellar: the owned lock in a crate, and a page that is brought.

## Open

- Whether a drive has one tree or the run has one. Moves between drives need both locks today.
- What of part 1 is worth doing before part 3 can follow. Alone it moves the answer and does not
  shorten a wait; it does take the other processes off the link.
