# Arguments and answers: how a call crosses into a handler

A Win32 handler is written once, in the 32-bit stdcall layout: `args` has a place for each dword of
the 32-bit stack, `this` counted as 0 for a COM method or a C++ one. The bridge puts in it the value
each argument's type says, whichever width called, so a handler uses an argument as it is. This
page is how each side knows what an argument or an answer is, and where that is decided.

## One type parse

Every function's signature is written once, as the `sig` of its spec, `RET Name(params)`; a
COM method's is its parameters without the interface pointer, which comes first.
[`system/signature.js`](../../modules/core/src/system/signature.js) reads it, once for every tool
and layer:

- `KINDS` maps a typedef to its kind: `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `u64`, `i64`, `f32`,
  `f64`, `ptr` (an address), `size` (an unsigned pointer-sized integer: `size_t`, `WPARAM`,
  `ULONG_PTR`), `iptr` (a signed one: `LPARAM`, `LRESULT`, `LONG_PTR`), `handle` (a value the host
  makes up) and `struct` (a structure by value). `kindOf` adds what no table lists: a `*`, an
  array, an `LP`/`P`/`REF` typedef or a `...PROC` is a `ptr`, an `H...` a `handle` unless it is an
  address (`HMODULE`, `HGLOBAL`), `unsigned` a C integer's sign, an enum an `i32`. A type it does
  not know has no kind (null): nothing guesses a dword's sign.
- `parametersOf` gives each parameter its kind and the dwords it fills in the 32-bit layout;
  `layoutOf`, `pointersOf` and `outsOf` count from the same parse.
- `resultKindOf` gives a result's kind, `void` among them.
- `declarationOf` derives from a signature what the bridge reads of a call: `argBytes`,
  `quadwords`, `floats`, `structs`, `addresses`, `sizes`, `numbers` (each other pointer-sized
  integer, by its sign), `list` (it ends in `...`) and `returns` (`'pointer'` for an address).
  `shapeOf` is a spec's: its `sig`'s declaration, a field the spec names beside it taking that
  field's place - what a signature cannot say, as a constructor's hidden flag. `bridge.register`
  and the COM tables read every spec through it, so a field the signature derives is never
  written twice.
- `slotsOf` makes an interface's table of its methods' signatures, in vtable order.
- `signatureIn` is a spec's `sig`, or the one a C++ function's decorated name states:
  [`system/undname.js`](../../modules/core/src/system/undname.js) reads such a name once, for
  `__unDName`, for the call (`signatureOfName`) and for the bytes a missing import pops.
- `isDeclared` says whether a spec has either. One with a count of bytes alone is for a function
  with no public prototype: a 64-bit program's call to it is a divergence, said once, since an
  address past 4 GiB among its arguments arrives as its low dword.

A COM table is held to its interface's public header by the sweeps that publish it (167 tables):
the methods in the header's order, each argument passed as it says
(`win32/common/com-declared.fixture.js`; the facts are `com-interfaces.fixture.json`, written from
the headers by `tools/generators/com-interfaces.mjs`). A slot with nothing behind it is listed
there, and a method under a name its table does not have is refused when the table is made
(`methodsBy`, `bridge/com-seam.js`).

The checks read signatures through it (`tools/checks/check-signatures.mjs`,
`check-method-signatures.mjs`, `check-wide-addresses.mjs`, `check-pointer-outs.mjs`). A spec a
helper makes is given its signature as an argument of the helper, or as `signed(sig, spec)`.
`tools/checks/diff-declarations.mjs` is the proof that a change of
how specs are written declares every export as before: the set of exports and each one's bytes, wide arguments,
addresses, sizes and result, name by name, before and after.

## A pair's declaration

A function Windows exports as an A and a W is one entry of its library's table, by its base name
and marked `text`; `paired` makes the two exports of it ([`win32/common/text.js`](../../modules/core/src/layers/win32/common/text.js)):

```js
return paired(guest, {
    GetMenuString: {
        text: true,
        sig: 'int GetMenuString(HMENU hMenu, UINT uIDItem, LPTSTR lpString, int cchMax, UINT flags)',
        handler: ([menu, item, out, room], text)=>
            text.write(wholeAddress(out), titleOf(menu, item), room | 0),
    },
});
```

- The `sig` is written once: `LPTSTR`, `LPCTSTR`, `TCHAR` and their like become each width's own
  type, and a type of both widths is written `DEVMODEA/W`. Every other field of the entry is both
  functions'.
- The handler is given, after the arguments, the text of the call's width (`guest.A` or `guest.W`)
  and reads, measures and writes with it. A helper is handed that text on, never a boolean.
- A name Windows also exports with no letter (`BroadcastSystemMessage`) says whose function it is:
  `bare: 'A'` or `bare: 'W'`.
- The `unicode` mark of a message in user32 is not a call's width: it is the state of a message on
  its way to a procedure of either kind, and stays a boolean.
- Where Windows answers the two apart, the entry says so in a field `A` or `W`:
  `W: { why: 'the reason', handler }`. One with no `why` is refused, and it has a test of its own.
- A structure with characters in it is one `struct` whose text is of the kind `tchar`, laid out
  with `at(pointerSize, text.unit)`.

The pair is tested A against W over seeded texts (`win32/common/text.fixture.js`), and again in a
64-bit process whose memory lies past 4 GiB, where an address cut to its low dword faults. A
library's gate (`user32/pairs.test.js`) fails for a pair with text in its signature and no case.
`tools/checks/check-text-pairs.mjs` counts what is still written
the older way, a pair in two entries or a width as a flag, and the count may only fall.

## The decode

`argumentPlan` ([`bridge/internal/arguments.js`](../../modules/core/src/layers/bridge/internal/arguments.js))
turns a function's declaration into one kind per slot when it is registered, and `valueOf` is the
one place a kind is read. `readLongArguments` gives it a 64-bit call's slots: the first four in RCX,
RDX (kept in R11 by the stub), R8 and R9, a float or a double among them in its XMM register, the
rest on the stack past the return address and the 32 bytes of home space. What a caller passed for
`...` is one more argument, the address of the first of it: a variadic function and its `va_list`
form are one handler. On x86-64 the registers that hold a part of it are put in the home space
first, so the slots lie in a row. `readCall` reads a 32-bit
call's stack in one span, and `typedArguments` makes each dword the value its kind says. What the
handler gets:

| Kind | `args` |
| --- | --- |
| `i32`, an enum, a dword nothing is declared of | the low dword, by its sign |
| `u32`, a handle | the low dword, unsigned |
| `u16`, `i16`, `u8`, `i8` | that many bits of it, whatever the caller left above them |
| an address | whole where the high dword names one past 4 GiB, else the low dword, unsigned |
| a size | the low dword, unsigned; the largest (0xffffffff) where the slot is past one |
| a size of a spec that says `wholeSizes` | the number whole, unsigned; a bigint past 2^53 |
| any other pointer-sized integer (a LONG_PTR, a WPARAM) | the number whole, by its sign; a bigint past 2^53 |
| a quadword (an integer or a structure of eight bytes) | its two dwords |
| a float, a double | its bits: one dword, two |
| a structure past eight bytes | the dwords of the caller's copy, read where its address is |

A size past 4 GiB is legal where nothing is copied for it: a reservation, a view, a protection, a
range told or watched, another process's memory. Those specs say `wholeSizes` (VirtualAlloc and its
family, MapViewOfFile, ReadProcessMemory, HeapCreate's maximum) and read the number by `sizeOf`. Every
other - a heap's block, a string's room, a memcpy - refuses the largest dword as it would refuse
the size.

A handler that wants a dword of a pointer-sized integer says so (`lowDword`; `countOf` for a count,
the largest dword past one; `common/pointers.js`): `>>> 0` throws on a bigint.
`check-wide-addresses.mjs` calls every export that takes one with a value only a bigint holds.

A message keeps its WPARAM and LPARAM whole through every way it goes - sent, posted, to another
thread or process, in a MSG, to a hook - and its LRESULT comes back whole
(`win32/common/message.js`, decision A63). A number holds all but a program's own quadword past
2^53; that one is its dword to the procedures on this side, with the value as it came beside it
(`messageParams`), and the program's procedures are handed what came (`paramsOf`).

An export the host calls itself - ole32 locking a block of kernel32's - goes through the same
declaration (`bridge.callExport`): a value the caller holds, whole or a dword of either sign, reaches
the handler as its type says, and the answer comes back by the kind of its result.

One decode serves every caller: the dispatcher, and every test and check that calls a handler as
the bridge does (`callArguments`, `long-call.fixture.js`). Three gates hold it:

- [`arguments.test.js`](../../modules/core/src/layers/bridge/internal/arguments.test.js) to the
  decode it replaced, with the patch each handler made of an argument at each use (`patched`), on
  20000 seeded declarations, registers, XMM lanes and stacks and 4000 of a 32-bit stack; a mutant
  that reads a high dword as signed, cuts an address or keeps what lies above a WORD fails it.
- `tools/checks/diff-handlers.mjs` calls every export's handler of two checkouts with the same
  seeded slots, each through its own checkout's decode, and compares the answer, the fault and the
  memory written.
- `tools/checks/check-signatures.mjs` counts the exports with no signature, the types of no kind
  and the places where a handler makes an argument again what its type made it; each only falls.

A handler still takes a quadword as two dwords.

## The answer

A handler answers a dword, a bigint (RAX whole), or a quadword the 32-bit way (`answerHigh` for
EDX). How a 64-bit caller's RAX takes a dword answer is decided by the function's result kind,
`returns` in its spec (`zeroExtendsOf`, decision A293):

- zero-extended: `ptr` (written `'pointer'` in the specs), `u8`, `u16`, `u32` - an address the
  handler answers past 4 GiB goes in whole;
- by its sign, a number past a dword whole: no `returns` (an int's answer), `i8`, `i16`, `i32`, `handle` (INVALID_HANDLE_VALUE
  is -1 whole), `iptr` (LRESULT), `size` (its errors are `(size_t)-1` and `(size_t)-2`), `void`.

Any other kind - a float, a quadword, a misspelling - is refused when the function is registered:
its handler writes that answer itself (a float into XMM0), and a dword answer would be widened by
a sign it does not have. An answer that comes after a wait is placed the same way (`lateAnswer`
in `bridge/module.js`).

## Trap cost

`dispatcher.dispatch` on the bridge's test machines (`long-machine.fixture.js` and a 32-bit one),
each kind of call in a process of its own, best of 7 rounds of a million calls, three runs, node
26, before and after the decode by kind: a 64-bit call of five dwords, one an address, 212-216 ns
before and 212-222 after; a 64-bit call of a quadword, a double, a size, a dword and a structure
of four dwords, 257-261 before and 249-251 after; a 32-bit call of five dwords, whose read did not
change, 51.4-52.0 before and 51.5-51.6 after. No bench under `tools/bench` crosses into a handler:
its micro workloads are the translator's alone.
