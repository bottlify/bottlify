/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { heapGrownBy } from '../../../system/heap-grown.fixture.js';

import {
    buildStub, createThunkTable, DEFAULT_THUNK_CAPACITY, FORWARD_SAVE, STUB_SIZE,
} from './thunks.js';

const PORT = 0xb077;

test('a stub raises its trap and returns the way its convention says', ()=>{
    const stdcall = buildStub({ trapId: 3, port: PORT, popBytes: 8 });
    assert.equal(stdcall.length, STUB_SIZE);
    assert.deepEqual([...stdcall.subarray(0, 11)],
        [0x66, 0xba, 0x77, 0xb0, 0xb8, 3, 0, 0, 0, 0xef, 0xc2]);
    assert.deepEqual([...stdcall.subarray(11, 13)], [8, 0], 'ret 8');

    const cdecl = buildStub({ trapId: 3, port: PORT, popBytes: 0 });
    assert.equal(cdecl[10], 0xc3, 'the caller cleans up, so a plain ret');
});

test('a forwarding stub jumps into the real function instead of returning', ()=>{
    // The jump is relative to the byte after it, and the whole preamble is
    // sixteen bytes: one to save the registers, ten for the trap and five for
    // the jump itself. Getting this wrong lands in the middle of an
    // instruction, which is not a failure anybody can read afterwards -- so it
    // is checked here rather than found in a guest.
    const address = 0x100200;
    const target = 0x37c49a8;
    const stub = buildStub({ trapId: 7, port: PORT, popBytes: 0, forwardTo: target, address });

    assert.equal(stub[11], 0xe9, 'jmp rel32 where the ret would have been');
    const relative = new DataView(stub.buffer).getInt32(12, true);
    assert.equal(address + 16 + relative, target);
});

test('a forwarding stub saves every register before the trap spends two of them', ()=>{
    // The function it forwards into may take its arguments in ECX and EDX, or
    // in EAX under a compiler's private convention, and the trap sequence
    // writes DX and EAX. Saved with one `pushad`, so the host can put them
    // back; a stub that only preserved the stack would hand a fastcall
    // routine the trap port as its second argument.
    const stub = buildStub({
        trapId: 7, port: PORT, popBytes: 0, forwardTo: 0x37c49a8, address: 0x100200,
    });
    assert.equal(stub[0], 0x60, 'pushad first');
    assert.equal(FORWARD_SAVE, 32, 'eight registers of four bytes');
    assert.deepEqual([...stub.subarray(1, 5)], [0x66, 0xba, PORT & 0xff, PORT >>> 8],
        'then the trap');

    const plain = buildStub({ trapId: 7, port: PORT, popBytes: 0 });
    assert.notEqual(plain[0], 0x60, 'an ordinary stub answers in EAX and saves nothing');
});

test('a forwarding stub keeps its target once the table is written', ()=>{
    const table = createThunkTable({ base: 0x100000, port: PORT });
    const plain = table.register('KERNEL32.dll!Sleep', 4);
    const watch = table.register('Storm.dll!#279', 0, { forwardTo: 0x1cf30 });

    const image = table.image();
    assert.deepEqual([...image.subarray(watch.id * STUB_SIZE, watch.id * STUB_SIZE + STUB_SIZE)],
        [...table.stub(watch.id)],
        'the slot in the table and the slot written later must be the same bytes');
    assert.equal(image[plain.id * STUB_SIZE + 10], 0xc2, 'an ordinary stub still returns');
    assert.deepEqual([...image.subarray(0, 3)], [0xf4, 0xeb, 0xfd], 'slot 0 is the park loop');
});

test('a full table refuses a slot rather than laying one outside its region', ()=>{
    // Four slots, one of which is the park loop. What follows the region in the
    // running machine is the guest's initial stack, so the slot after the last
    // one is not a slot at all -- it is executable bytes written over the
    // stack, and nothing downstream can tell that from a stub.
    const base = 0x100000;
    const capacity = 4 * STUB_SIZE;
    const table = createThunkTable({ base, port: PORT, capacity });

    const taken = [
        table.register('KERNEL32.dll!Sleep', 4),
        table.register('USER32.dll!PeekMessageA', 20),
        table.register('IDirect3DTexture8::LockRect', 16),
    ];
    assert.equal(taken.at(-1)?.address, base + capacity - STUB_SIZE, 'the last slot fits');

    assert.throws(
        ()=>table.register('IDirect3DTexture8::UnlockRect', 8),
        /full at 4 slots.*IDirect3DTexture8::UnlockRect/s,
        'the refusal names the capacity and what was being registered');

    assert.equal(table.count, 4, 'a refused registration takes nothing');
    assert.equal(table.image().length, capacity, 'and the image still fits the region');
});

test('a hook stub pushes only EDX, not the whole register file, and holds EIP', ()=>{
    // A hook whose convention (fastcall) carries a live argument in EDX needs
    // it saved before `mov dx, port` clobbers half of it -- but only EDX, not
    // the 32 bytes `pushad` costs: a hook runs on whatever stack depth the
    // guest's own call already reached, and has nowhere to jump to since the
    // host decides the destination only once the handler has run.
    const stub = buildStub({
        trapId: 9, port: PORT, popBytes: 0, pushEdx: true, holdEip: true,
    });
    assert.equal(stub[0], 0x52, 'push edx, not pushad');
    assert.deepEqual([...stub.subarray(1, 11)],
        [0x66, 0xba, PORT & 0xff, PORT >>> 8, 0xb8, 9, 0, 0, 0, 0xef],
        'then the trap, eleven bytes total');
    assert.deepEqual([...stub.subarray(11)], new Array(STUB_SIZE - 11).fill(0xcc),
        'nothing after the trap: no ret, no jump -- the host writes EIP itself');
});

test('a stub that saves every register without forwarding still traps with them intact', ()=>{
    // A site hook's own stub: every register saved, because the whole point
    // is to read and possibly rewrite all eight, and neither a `ret` nor a
    // `jmp` baked in -- the outcome (which of the eight change, and where
    // EIP goes) is decided only once the handler has run, the same reason a
    // slot hook's `pushEdx`+`holdEip` stub holds EIP. Each flag already
    // existed on its own; this is the first stub to need both together.
    const stub = buildStub({
        trapId: 9, port: PORT, popBytes: 0, saveRegisters: true, holdEip: true,
    });
    assert.equal(stub[0], 0x60, 'pushad first, same as a forwarding stub');
    assert.deepEqual([...stub.subarray(1, 11)],
        [0x66, 0xba, PORT & 0xff, PORT >>> 8, 0xb8, 9, 0, 0, 0, 0xef],
        'then the trap, eleven bytes total');
    assert.deepEqual([...stub.subarray(11)], new Array(STUB_SIZE - 11).fill(0xcc),
        'nothing after the trap: no ret, no jump -- the host writes EIP itself');
});

test('the table defaults to the capacity the module reserves for it', ()=>{
    const table = createThunkTable({ base: 0x100000, port: PORT });
    assert.equal(DEFAULT_THUNK_CAPACITY % STUB_SIZE, 0);
    for (let taken = table.count; taken < DEFAULT_THUNK_CAPACITY / STUB_SIZE; taken++)
    {
        table.register(`slot-${taken}`, 0);
    }
    assert.throws(()=>table.register('one too many', 0), /stub table is full/);
});

test('a stub\'s bytes are given by its address, except where they cannot run elsewhere', ()=>{
    const base = 0x100000;
    const table = createThunkTable({ base, port: PORT });
    const close = table.register('ntdll.dll!NtClose', 4);
    const watched = table.register('KERNEL32.dll!Sleep', 4, { forwardTo: 0x401000 });
    assert.deepEqual(table.stubAt(close.address), table.stub(close.id),
        'the stub, which carries its id and pops its own arguments');
    assert.equal(table.stubAt(watched.address), null, 'a forwarding stub\'s jump is relative');
    assert.equal(table.stubAt(base), null, 'the park loop is no stub');
    assert.equal(table.stubAt(close.address + 1), null, 'inside a slot is no stub');
    assert.equal(table.stubAt(base + 100 * STUB_SIZE), null, 'nor is a slot not yet taken');
});

test('a library\'s stubs take its own slots, whatever was registered before them', ()=>{
    const base = 0x100000;
    const made = ()=>createThunkTable({ base, port: PORT, librarySlots: 8 });
    const first = made();
    assert.equal(first.register('<early>', 0).id, 9, 'past the libraries\' slots');
    const a = first.within(0, 3, ()=>['A!one', 'A!two'].map(name=>
        first.register(name, 0).id));
    const b = first.within(3, 5, ()=>first.register('B!one', 0).id);
    assert.deepEqual([a, b], [[1, 2], 4]);
    assert.equal(first.register('<late>', 0).id, 10);

    const second = made();
    assert.equal(second.within(3, 5, ()=>second.register('B!one', 0).id), 4, 'B first');
    assert.equal(second.within(0, 3, ()=>second.register('A!one', 0).id), 1);
    assert.equal(second.stubAt(base + 2 * STUB_SIZE), null, 'a slot not taken holds no stub');
});

test('a library with more stubs than its slots is refused, naming the stub', ()=>{
    const table = createThunkTable({ base: 0x100000, port: PORT, librarySlots: 4 });
    assert.throws(()=>table.within(0, 1, ()=>{
        table.register('A!one', 0);
        table.register('A!two', 0);
    }), /A!two/);
    assert.equal(table.register('<after>', 0).id, 5, 'the slots are given back to nobody');
});

test('table output fills the original guest frames, holes and split slots included', ()=>{
    for (const long of [false, true])
    {
        const base = 0x200000;
        const table = createThunkTable({ base, port: PORT, long, librarySlots: 4096 });
        table.within(4095, 4096, ()=>table.register('last', 4));
        table.register('later', 0);
        const length = 4098 * STUB_SIZE;
        for (const step of [65536, 65531, 7])
        {
            const out = new Uint8Array(length).fill(0xaa);
            table.writeInto((at, bytes, make)=>{
                assert.equal(at, base);
                assert.equal(bytes, length);
                for (let i = 0; i < bytes; i += step)
                {
                    make(out.subarray(i, i + step), i);
                }
            });
            assert.deepEqual([...out.subarray(0, 3)], [0xf4, 0xeb, 0xfd]);
            assert.ok(out.subarray(3, 65536).every(byte=>byte === 0));
            assert.deepEqual(out.subarray(65536, 65552), table.stub(4096));
            assert.deepEqual(out.subarray(65552), table.stub(4097));
            assert.deepEqual(out, table.image());
            out.fill(0x11, 65552);
            table.writeSlot(4097, (at, bytes, make)=>{
                assert.equal(at, base + 65552);
                assert.equal(bytes, STUB_SIZE);
                make(out.subarray(65552, 65559), 0);
                make(out.subarray(65559), 7);
            });
            assert.deepEqual(out, table.image());
        }
    }
});

test('a plain stub keeps its bytes to pop alone, one with something of its own all it has', ()=>{
    const COUNT = 20_000;
    const table = createThunkTable({ base: 0x100000, port: PORT, capacity: (COUNT + 8) * 16 });
    const kept = heapGrownBy(()=>{
        for (let i = 0; i < COUNT; i++)
        {
            table.register('X!Add', i % 5 * 4);
        }
    }) / COUNT;
    assert.ok(kept < 16, `${kept.toFixed(1)} bytes each`);
    assert.deepEqual(table.stub(3), buildStub({ trapId: 3, port: PORT, popBytes: 8 }));
    const forwards = table.register('X!On', 0, { forwardTo: 0x37c49a8 });
    assert.deepEqual(table.stub(forwards.id), buildStub({ trapId: forwards.id, port: PORT,
        popBytes: 0, forwardTo: 0x37c49a8, address: forwards.address }));
    assert.equal(table.stubAt(forwards.address), null, 'it runs nowhere else');
});
