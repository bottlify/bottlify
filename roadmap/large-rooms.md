# Large rooms asked for in one piece

Status: a list of work, 2026-12-25; what is done is said. No memory was measured for it.

A small bottle's memory is in pieces long before it is full, so a room of a mebibyte or more may
be refused while many times that is free. The report names every such room as it is asked for
(`largeRooms`, `workerLargeRooms`). These are the places in OpenGL that ask, found by reading;
each is to work by rows, bands or pieces, unless it needs one piece.

| Place | What is asked for | State |
|---|---|---|
| levels on their way to the GPU (`gpu.js` `uploadRows`, `uploadDecoded`) | a level's texels, or its decoded blocks | done: 256 KB pieces |
| S3TC level read back, or a rectangle of blocks written into it (`decodeInRoom`, `writeSubImage`) | the level's texels whole | open: the rectangle alone |
| a sized level converted, read as RGBA or into a client's layout, made blank (`eachDecoded`) | numbers of 8 bytes, 32 a texel: 134 MB for 2048 x 2048 | done: 1,024 texels at a time |
| `blankTexels` | a level of zeros | open |
| `glReadPixels`; `glTexImage2D` that unpacks | the rectangle, plain memory outside the guest's | open |
| a level's blocks (`gl/blocks`) | the level | open: the pieces of a chain |
| the command ring with its proofs | 1.21 MB of the guest's heap | open: two rooms, the ring by the bottle's size |
| RGBA kept for a read, a spilled level, display lists, immediate mode | as long as the data | open |
| level read-backs, fills by a clear, the bitmap copy of a window | the level or the window | open |
| a frame converted for the page (`present/converted`) | 1.17 MB at 640 x 480 | open |
| a buffer object's store, `glMapBuffer` | the buffer | stays: the program is given one address |
