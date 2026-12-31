# The cache's background writes off the program's thread

A plan, nothing built. The keeper of the run's cache lives on the engine's thread, which is the
program's, and a write of an origin-private file is synchronous: while the disk stands, so does the
program. Seen once on an 8 GB Mac, The Sims 2: 256 KiB of a pack took 635.5 ms (`holdDiskPeak`).

## How often

Of that program's 12 minutes, calls of the disk past 8, 50 and 200 ms: 2, 1 and 1. The same run's
worst frames were 7,558, 1,793, 925 and 810 ms, and only one call of the disk was past 200. So this
takes away one stop of a run like that, and the rest have another cause, to be found first
(`sleeps: true`, `worstSliceMs`).

## What moves

Only what nobody waits for: bodies idle long enough to leave memory (`sweepPart`) and a save's
(`savePart`). What a program waits for stays where it is: a page put out or brought back for room, a
body raised, a bound met at a put. Those are the next question, once a report says how long they took.

## How

1. **The state is there.** A body larger than a sweep's part goes out over several sweeps, HOT and
   read meanwhile, and is cooled once all of it is on the disk (`outgoing`, `writeOutPart`). A
   background write is that with the write made elsewhere: the keeper takes the body's place in a
   pack, holds the body as a reader does, and leaves a request (pack, place, where the bytes lie,
   length) in a ring. The answer sets `F_ON_DISK`; the next sweep cools the body with no call of
   the disk. The sum is made by the writer, which reads the bytes anyway.
2. **Who writes: the unpacker's worker.** It has the run's memory, opens at its first request and
   closes after 10 s with none. In play it sleeps closed, so no thread is added for good; while a
   game writes every second it stays open, and what it weighs then is to be measured.
3. **Handles.** Safari gives one handle a file, to one thread. The writer has a pack of its own
   beside the keeper's, smaller (8 MiB, not 64). Full, or as the writer closes, it lets the handle go
   and the keeper opens it. A body wanted from it before that is asked of the writer, which the
   program's thread waits for: a hop, and the write under way at the worst. A body still HOT is read
   from memory and asks nobody.
4. **What waits in memory.** Bodies not yet written stay where they are. No more than 4 MiB are asked
   for at once (a sweep's `COOL_PASS_BYTES`): with that much waiting a sweep asks for no more. So a
   disk that stands costs 4 MiB past today's and the bodies that went idle meanwhile, and a want of
   room takes those by today's way, on the keeper's thread.
5. **A disk that fails.** The body never got `F_ON_DISK`, so nothing is lost: it stays HOT, its place
   in the pack is given up (`giveUpOutgoing`), the refusal is counted and room is made as today. A
   writer that is gone answers nothing: its requests are taken back as a gone thread's, its pack is
   opened by the keeper and cut to what was answered.

## Before it is built

- `slowCalls` of three runs on the Mac, by call and file: with none past 50 ms the plan is closed.
- A test disk that stands for 600 ms in a write: the program's thread must not stop, which fails now.
- What the open worker weighs in Safari, and a raise from the writer's pack against one from a file.
