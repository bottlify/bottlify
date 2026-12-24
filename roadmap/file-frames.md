# One set of frames for a file

Status: plan, its gate written, no other code. 2026-12-23. Nothing here was measured.

Windows keeps one copy of a file's pages. Every view of it, in any process, maps those pages, and
a cached read or write through a handle goes to them too. So a store in one view is in every other
at once. A launcher and its game that talk through a mapped file count on it.

## What there is now

- A view's clean frames are filled from the file's blocks in the run's cache, each process its own
  copy; the first write makes the frame its process's.
- `file-views.js` makes views agree by copying the pages written, at the edges of a turn, between
  the processes of one engine thread.
- Two views do not agree within a turn. Two processes in workers of their own agree once one
  flushes or unmaps, and only for what the other maps after it.

## What it would take

1. **A file's name for the whole run.** A section finds the file's frames by the volume and the
   file's number (`fileId`), in shared memory, from any worker. The last view or handle ends it.
2. **Frames no process owns.** A frame of the file is held by the file, and mapped by any number of
   spaces, for writing too. Cellar maps a body into several spaces for reading (`lend`); what is
   missing is a writable one, and who maps it, so that putting it out takes it from every space.
3. **Written once for all.** Whether a page was written is said of the file's frame, not of a
   space's. A flush, the last unmap and a put-out give it to the volume.
4. **Handles over the same frames.** The volume's `read` and `write` go to a frame of the file where
   there is one, else to its pieces as now.
5. **Copy-on-write apart.** A view of FILE_MAP_COPY takes the file's frame until it writes, then a
   frame of its own, charged to its process. The file's frames are charged to none.
6. **What goes then:** the copying in `file-views.js` with its watch over writes, and the `own` of a
   shared view's frame.

A view starts on 64 KiB of its file, which is a frame, so any two views meet frame on frame.

## Order

The gate first: seeded stores and reads by two processes through views and handles, on one thread
and in workers, each against one model of the file. It is there (`randomPair` in
`tools/fixtures/random-views.mjs`, run by `file-views-*.itest.js`); in workers it unmaps before each
hand-over, all that is promised now (`apart`), and the frames make that go. Then 2 in Cellar, 1 and 3 for one process, 4,
and the processes in workers last. `shared-views.js` (sections of the page file) can stand on the
same frames afterwards.

## To find out before any code

- Which programs need it: none was met whose fault this is.
- What a put-out costs that has to wait for every space's sections to be quiet.
- What a file smaller than a frame, or its end within one, does to the first point: its frame is
  held whole for a few bytes.
