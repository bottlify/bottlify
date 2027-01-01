# D3D10 and D3D11 CPU tessellation

Off by default. [tessellator.js](tessellator.js) is the cold entry for one graphics thread.
It uses [system/rust-module.js](../../../../system/rust-module.js) to load the build matching
the run and places one private room with `run.place`. Rust owns the layout tag, result counts
and six sets of edge coefficients. There are no per-patch allocations or host calls.

## One patch

```js
const cpu = createTessellator(run);
const status = cpu.tessellate(domain, partition, output,
    srcLo, srcHi, srcBytes, xyLo, xyHi, xyBytes, indexLo, indexHi, indexBytes);
```

All arguments are i32 words taken as unsigned. Each span uses a byte address, low word first,
and a length in bytes. Use high word zero on memory32. Addresses can be unaligned and can
be zero only for an empty span. The full declared spans and the private room must be
pairwise disjoint and in linear memory. Lend them exclusively for the entire call.

Domain numbers match the patch records in [tessellator-wgsl.js](../tessellator-wgsl.js).
Point the source at the first float of the factors, in this order.

| Domain | Source f32 values | Required bytes |
| --- | --- | --- |
| 0 isoline | density, detail | 8 |
| 1 triangle | U=0, V=0, W=0, inside | 16 |
| 2 quad | U=0, V=0, U=1, V=1, inside U, inside V | 24 |

- Partitioning 0 integer, 1 pow2, 2 fractional odd, 3 fractional even. The first two round
  up alike. Isoline density always rounds up as an integer.
- Output 0 points, 1 lines, 2 clockwise triangles, 3 counterclockwise triangles.
  For isolines all non-point outputs join consecutive vertices within each line.
  For surfaces line output joins consecutive vertices in the full patch.
- The outputs are f32 pairs (u, v) and i32 indices local to this patch. A triangle's
  third coordinate is 1 - u - v. Only the exact used prefixes are written.

`cpu.count(domain, partition, output, srcLo, srcHi, srcBytes)` runs the same size calculation
without emitting. Either entry on success sets `cpu.counts[0]` points and `cpu.counts[1]`
indices in shared memory. Allocate 8 bytes per point and 4 per index. A nonpositive or NaN
outer factor culls the patch successfully with both counts zero.

| Answer | Meaning |
| --- | --- |
| 0 | Complete |
| Positive | Supply the missing span and repeat |
| -1 | Unknown domain, partitioning or output, returned only when the reporter returns |
| -2 | Invalid span, overlap or address overflow |
| -3 | Invalid room or wrong layout |

For a positive answer, `status & 3` identifies factors (1), points (2) or indices (3).
`status & ~3` is the total byte length needed for that span. Shortages are reported in
that order. Every nonzero answer leaves all memory unchanged, including the previous
counts. Treat a negative answer as terminal.

Both entries throw for an unsupported mode by default. To report it at the device, use
`createTessellator(run, onUnsupported)`. Only a Rust result of -1 calls
`onUnsupported(domain, partition, output)`, once. Both entries pass fixed arguments
without building arrays. Error text is constructed only when throwing.

Rust exports take `cpu.word` first, the index of the room's first 32-bit word. JS supplies it.
Call `cpu.release()` after the last patch. This gives the room back once. Both entries,
including saved references, then throw TypeError. Stop using the counts view at release.

## Gate

[tessellator.itest.js](tessellator.itest.js) compares both builds against the CPU
[reference](../tessellator.js) and reads every float bit and index back against the
1,500 patches in [the corpus](../tess-corpus.json.gz). Each width also runs 64 sets of
48 patches covering every domain, partitioning and output. Cases include unequal edges,
collapsed rows and columns, halfway rounding, subnormals, infinities and NaNs.
The gate checks short spans and replay, disjoint scratch, alias rejection, unaligned
access, unsupported reports and throws, reuse after release and 64-bit addresses on both
sides of 4 GiB. Direct writes in a fresh room set both counts for a unit quad, a culled
quad and a factor-two quad without a count call.

Only [lib.rs](lib.rs) is hashed. Rebuild with rustc 1.100.1 and the repository's
`modules/core/scripts/build-rust-bytes.mjs --changed`. Use offline Cargo on the VM.
Run Node tests from `modules/core` with the workspace preload and the VM measurement lock.

## НЕ НАПИСАНО

- Activation, resource ownership, scheduling and journal reporting belong to the integrating
  device. This entry is unconnected to the renderer.
- This is the single-patch CPU stage. Hull and domain shaders, GPU counting and writing,
  batching, running offsets, indirect draws and the graphics command stream remain separate.
- The owner must keep all places live. Rust checks linear bounds and overlap, and cannot
  determine Cellar ownership from addresses. Each declared length must fit in u32.
