# How a D3DX effect holds its values

Status: done, five steps. 2026-12-22. The state it describes is `cloud/com-wide`'s (b9ba70644);
nothing here was measured, and what is not known is said at the end.

ID3DXEffect in a 64-bit process, by the rule for the whole shell: values in the guest's memory, laid
out at the process's width, read in place, no 32-bit words of our own, no second copy.

## Today

The values are where they should be. Each top-level parameter has one block of the program's heap (a
store): a dword saying when it was last written, then the data. The setters in the guest
(`effect-setters.js`) write it, the pass's commit (`effect-commit.js`) and the host read it there. A
value recorded into a parameter block is a heap block too.

Two things the shell kept outside the guest's memory: an effect's lights and material (104 bytes a
light and 68, JavaScript arrays), and the address of each string a store owns (a map beside the slot
that already held it).

What is 32-bit is every pointer:

| Where | The pointers held as dwords | At 64 bits |
| --- | --- | --- |
| the data of a texture, string or shader parameter | the value itself, 4 bytes | the program's pointer is cut; `GetValue`, `SetValue` and `Bytes` say 4 where D3DX says 8 |
| a handle's record (`HANDLE`) | data, version | ours, below 4 GiB: right, but dwords |
| the effect's block (`EFFECT_BLOCK`) | arena, clock, tables, Walk, Resolve | the same |
| a pass's table (`COMMIT`), an expression (`CELL`, `EXPRESSION`) | device or state manager, versions, data | the state manager is the program's and may be past 4 GiB |
| the table of names | the name, the record | ours |
| a name given for a handle (`h` is a `u32` in the setters) | the argument | a literal of an x64 program lies in its image, by default at 0x140000000: `Resolve` reads the text at its low half |
| D3DXEFFECT_DESC, PARAMETER, TECHNIQUE, PASS, FUNCTION_DESC | names, semantics, bytecode | written as dwords: every field after the first is misplaced |
| `SetMatrixPointerArray` | each matrix's address | read as a dword |

The host's own path did not work at 64 bits at all: it took a device's method from `slot * 4` of a
table whose entries are eight bytes, so a pass called another method than it meant, and gave
EndStateBlock four bytes for a pointer. Step 1 fixes both.

`Walk` is not placed in a 64-bit process, so there every Begin/BeginPass/CommitChanges that has
something to set is a crossing. The code says why: SetNPatchMode's FLOAT goes in XMM1, a state
manager may lie past 4 GiB, and no gate runs over a 64-bit layout.

## The layout

1. **One declaration a record.** `HANDLE`, `EFFECT_BLOCK`, `TECHNIQUE`, `COMMIT`, `CELL`,
   `EXPRESSION`, a pass's entry and a name's slot are slots, every one as wide as a pointer whether
   it holds one or a number: `recordsAt(width)` in `effect.js`. Guest code cannot import it; there an
   offset is the slot's number times `pointerBytes`, which folds to a constant. No field is placed by
   hand at either width, and a handle's eight slots make its 32 and 64 bytes.
2. **A parameter's data as D3DX lays it out**: a number 4 bytes, a texture, string or shader a
   pointer, a structure its members one after another. The model (`effect-model.js`,
   `effect-binary.js`) is built for a pointer size, so `bytes` and each offset come from it alone.
   The file of a compiled effect keeps its own 4-byte slots; reading it maps slot to offset.
3. **The store's head is 8 bytes** at 64 bits (version, padding), so a pointer that starts the data
   is aligned.
4. **A handle's record is 64 bytes at 64 bits**, 32 at 32 (decided). The setters tell a handle from a name by
   `offset & (size - 1)`, and guest code has no integer division, so 40 will not do. An arena holds
   4096 records there in place of 8192: 256 KiB, as today.
5. **No host copies.** Lights and material move into the effect's own heap block, where the device's
   setter reads them in place. `store.strings` goes: the slot is the owner's pointer.
6. **Pointers walked as pointers** in the guest code: `h`, `Resolve`'s name, the device, its vtable
   and method, each version and data address are `ptr`. What stays in JavaScript is the model (names,
   types, passes) and the map from a handle's address to it, used by the host's path alone.

## The order

Each step is a commit with its test, and the 32-bit guest code is the check on all of them: the
layouts at 4 bytes are today's, so **`effect-setters.x86.js` and `effect-commit.x86.js` must come
out of the build byte for byte as they are**.

1. Done: the tables of ID3DXEffect and ID3DXEffectCompiler declared by signature and held to
   `d3dx9effect.h` by `asDeclared`, a D3DXHANDLE an address (`const char *`), the five DESC structures
   at the width, a method taken from its table's own slot (`effect-wide.test.js`).
2. Done: the model at a pointer size, the store's head, textures, strings and shaders as pointers.
3. Done: the records and the setters' pointers. Gate: the setters' differential (host against
   guest) in a 64-bit process whose names, matrices and textures lie past 4 GiB
   (`effect-guest-wide.test.js`). Before it, a name past 4 GiB was read at its low 32 bits: with
   nothing there the call went to the host, with another parameter's name there that one was set.
4. Done: `Walk` placed at 64 bits, a table refused for SetNPatchMode. Gate: the same passes committed by
   the host and by the guest over the 64-bit layout, what the device and a state manager past 4 GiB
   are given compared call by call (the same file). A texture or a shader is an entry of its own
   kind there, its pointer whole.
5. Done: lights, material and strings out of JavaScript. A light or the material a pass builds is a
   block of the effect's, given to the setter where it is; a string belongs to the slot that holds
   it. A parameter block and a structure set whole have copies of the text: before, a string set
   again after a block recorded it left the block with the address of freed memory.

## What a frame makes

Objects the effect's own code (`effect.js` and the built-ins it calls) makes on the thread that runs
the program, a BeginPass and EndPass, 32 bits, by V8's allocation sampling at one byte after 20 000
passes of warming, node 24, three runs of 200 passes each, the machine under other tests' load:

| Pass | Before step 5 | After |
| --- | --- | --- |
| the host's: two lights and a material | 163, 175, 175 objects; 14.8, 15.0, 15.0 KB | 117, 123, 123; 10.6, 10.7, 10.7 KB |
| the host's: two render states | 133, 115, 108; 11.9, 9.9, 9.7 KB | 137, 121, 112; 12.0, 10.0, 9.7 KB |

A pass the guest runs itself makes none, before or after, and nothing here is made on another thread.
At 64 bits every pass was the host's before step 4.

## Not known

- That D3DX at 64 bits gives a texture parameter 8 bytes, and packs a structure's members with no
  padding, is Wine's reading (`sizeof(void *)`), not measured on Windows. A structure holding a
  texture is the one case where it matters to a program.
- What the crossings of step 4 cost: no 64-bit title with effects has been profiled here.
