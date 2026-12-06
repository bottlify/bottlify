/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Body, EMPTY, ModuleBuilder, ValType, leb128s32, leb128s64, leb128u, withRangeAt,
    placesOf } from './encoder.js';
import { allowMemory64, ifRoom } from '../testing/memory64.js';
import { features, memory64 } from './features.js';

/**
 * Instantiates a built module, saying why when the engine refuses it: a
 * `validate` that answers false names nothing, and the error from a
 * compile does.
 *
 * @param {ModuleBuilder} m @param {WebAssembly.Imports} [imports]
 */
function instantiate(m, imports = {}){
    const bytes = m.toBytes();
    if (!WebAssembly.validate(bytes))
    {
        // Throws with the engine's own message.
        new WebAssembly.Module(bytes);
    }
    return new WebAssembly.Instance(new WebAssembly.Module(bytes), imports).exports;
}

test('LEB128 matches the format, negative constants included', ()=>{
    assert.deepEqual(leb128u(0), [0x00]);
    assert.deepEqual(leb128u(127), [0x7f]);
    assert.deepEqual(leb128u(128), [0x80, 0x01]);
    assert.deepEqual(leb128u(624485), [0xe5, 0x8e, 0x26]);
    assert.deepEqual(leb128u(0xffffffff), [0xff, 0xff, 0xff, 0xff, 0x0f]);
    assert.throws(()=>leb128u(-1), /not an unsigned/);
    assert.deepEqual(leb128s32(0), [0x00]);
    assert.deepEqual(leb128s32(-1), [0x7f]);
    assert.deepEqual(leb128s32(63), [0x3f]);
    assert.deepEqual(leb128s32(64), [0xc0, 0x00]);
    assert.deepEqual(leb128s32(-64), [0x40]);
    assert.deepEqual(leb128s32(-123456), [0xc0, 0xbb, 0x78]);
    assert.deepEqual(leb128s32(0x80000000), [0x80, 0x80, 0x80, 0x80, 0x78],
        'as its 32-bit pattern');
    assert.deepEqual(leb128s32(0xffffffff), [0x7f], 'the same pattern as -1');
    assert.deepEqual(leb128s64(-1n), [0x7f]);
    assert.deepEqual(leb128s64(0x7fffffffffffffffn),
        [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00]);
});

test('a function adding two i32s validates, instantiates and runs', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [ValType.i32, ValType.i32], results: [ValType.i32] });
    m.function(type, [], new Body().localGet(0).localGet(1).op(0x6a).toBytes(),
        { exportAs: 'add' });
    const { add } = /** @type {any} */ (instantiate(m));
    assert.equal(add(2, 3), 5);
    assert.equal(add(0x7fffffff, 1) | 0, -0x80000000);
});

test('an imported memory is read through a load with an offset', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1 });
    new DataView(memory.buffer).setUint32(8, 0x11223344, true);
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: 1 });
    const type = m.type({ params: [], results: [ValType.i32] });
    m.function(type, [], new Body().i32const(0).load('i32', { offset: 8 }).toBytes(),
        { exportAs: 'read' });
    m.function(type, [], new Body().i32const(0).load('i32_8u', { offset: 11 }).toBytes(),
        { exportAs: 'readByte' });
    const { read, readByte } = /** @type {any} */ (instantiate(m, { env: { memory } }));
    assert.equal(read(), 0x11223344);
    assert.equal(readByte(), 0x11);
});

test('a store lands in the memory at the offset asked', ()=>{
    // An import that declares a maximum links only against a memory that has
    // one: the translator declares one only for a memory it knows has one
    // (`maxPages`).
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 });
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: 1, max: 1 });
    const type = m.type({ params: [ValType.i32, ValType.i32], results: [] });
    m.function(type, [],
        new Body().localGet(0).localGet(1).store('i32_16', { offset: 0x100 }).toBytes(),
        { exportAs: 'store16' });
    const { store16 } = /** @type {any} */ (instantiate(m, { env: { memory } }));
    store16(4, 0xabcd);
    assert.equal(new DataView(memory.buffer).getUint16(0x104, true), 0xabcd);
    assert.equal(new DataView(memory.buffer).getUint16(0x106, true), 0, 'and only two bytes');
});

test('a global set inside a function reads back from JS, and an imported one is seen', ()=>{
    const m = new ModuleBuilder();
    const imported = m.importGlobal('env', 'base', ValType.i32, false);
    const counter = m.global(ValType.i32, true, 7);
    m.exportGlobal('counter', counter);
    const type = m.type({ params: [], results: [ValType.i32] });
    m.function(type, [],
        new Body().globalGet(counter).i32const(1).op(0x6a).globalSet(counter)
            .globalGet(counter).globalGet(imported).op(0x6a).toBytes(),
        { exportAs: 'bump' });
    const base = new WebAssembly.Global({ value: 'i32', mutable: false }, 100);
    const exports = /** @type {any} */ (instantiate(m, { env: { base } }));
    assert.equal(exports.bump(), 108);
    assert.equal(exports.counter.value, 8);
});

test('br_table dispatches to the case asked and to the fallback beyond them', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
    // block $out (result i32)
    //   block $fb block $c2 block $c1 block $c0  (local 0) br_table $c0 $c1 $c2 $fb  end
    //   i32.const 10 br $out end  i32.const 20 br $out end  i32.const 30 br $out end
    //   i32.const 99 end
    // Every label of a br_table must have the same arity, so the fallback is
    // a block of its own rather than the outer one that carries the result.
    const b = new Body();
    b.block(ValType.i32);
    b.block(EMPTY).block(EMPTY).block(EMPTY).block(EMPTY);
    b.localGet(0).brTable([0, 1, 2], 3);
    b.end().i32const(10).br(3);
    b.end().i32const(20).br(2);
    b.end().i32const(30).br(1);
    b.end().i32const(99).br(0);
    b.end();
    m.function(type, [], b.toBytes(), { exportAs: 'pick' });
    const { pick } = /** @type {any} */ (instantiate(m));
    assert.deepEqual([pick(0), pick(1), pick(2), pick(3), pick(-1)], [10, 20, 30, 99, 99]);
});

test('a loop with locals counts down and returns', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
    // local 1 = sum; loop: sum += n; n -= 1; br_if n != 0; end; return sum
    const b = new Body();
    b.loop(EMPTY);
    b.localGet(1).localGet(0).op(0x6a).localSet(1);
    b.localGet(0).i32const(1).op(0x6b).localTee(0);
    b.brIf(0);
    b.end();
    b.localGet(1);
    m.function(type, [ValType.i32], b.toBytes(), { exportAs: 'sum' });
    const { sum } = /** @type {any} */ (instantiate(m));
    assert.equal(sum(100), 5050);
});

test('a v128 add of four floats stores the lanes', { skip: !features().simd && 'no simd' }, ()=>{
    const memory = new WebAssembly.Memory({ initial: 1 });
    const view = new DataView(memory.buffer);
    [1, 2, 3, 4].forEach((lane, i)=>view.setFloat32(i * 4, lane, true));
    [10, 20, 30, 40].forEach((lane, i)=>view.setFloat32(16 + i * 4, lane, true));
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: 1 });
    const type = m.type({ params: [], results: [] });
    // f32x4.add is SIMD opcode 228
    m.function(type, [],
        new Body().i32const(32).i32const(0).loadV128().i32const(16).loadV128().simd(228)
            .storeV128().toBytes(),
        { exportAs: 'add4' });
    /** @type {any} */ (instantiate(m, { env: { memory } })).add4();
    assert.deepEqual([0, 1, 2, 3].map(i=>view.getFloat32(32 + i * 4, true)), [11, 22, 33, 44]);
});

test('a tail call to a sibling through the table',
    { skip: !features().tailCalls && 'no tail calls' }, ()=>{
        const m = new ModuleBuilder();
        const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
        m.table(2);
        const doubler = m.function(type, [], new Body().localGet(0).i32const(2).op(0x6c).toBytes());
        // f(x) = return_call doubler(x + 1); g(x) = return_call_indirect table[1](x)
        m.function(type, [],
            new Body().localGet(0).i32const(1).op(0x6a).returnCall(doubler).toBytes(),
            { exportAs: 'f' });
        m.function(type, [], new Body().localGet(0).i32const(0).returnCallIndirect(type).toBytes(),
            { exportAs: 'g' });
        m.element(0, [doubler, doubler]);
        const { f, g } = /** @type {any} */ (instantiate(m));
        assert.equal(f(20), 42);
        assert.equal(g(21), 42);
    });

test('a named function is in the name section a profiler reads', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [], results: [ValType.i32] });
    const index = m.function(type, [], new Body().i32const(7).toBytes(), { exportAs: 'f' });
    m.nameFunction(index, 'r00401000');
    const bytes = m.toBytes();
    assert.ok(WebAssembly.validate(bytes), 'valid with the section');
    const module = new WebAssembly.Module(bytes);
    const [section] = WebAssembly.Module.customSections(module, 'name');
    assert.ok(section, 'a name section');
    assert.ok(new TextDecoder().decode(section).includes('r00401000'));
    assert.equal(/** @type {any} */ (new WebAssembly.Instance(module).exports).f(), 7);
});

test('a hinted branch past an import names its function by index and its offset in the body', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
    m.importFunction('env', 'ignored', type);
    // f(x) = x ? 2 : 3, the if hinted unlikely; a register load put in ahead
    // of it afterwards, as the region emitter's deferred loads are.
    const b = new Body().localGet(0).unlikely().if(ValType.i32).i32const(2).else().i32const(3)
        .end();
    const at = b.hints[0];
    b.insert(0, new Body().i32const(0).localSet(1));
    assert.equal(b.hints[0], at + 4, 'moved with the bytes put in ahead of it');
    const bytes = b.toBytes();
    assert.equal(bytes[b.hints[0]], 0x04, 'the hint names the if');
    m.function(type, [ValType.i32, ValType.i32], bytes, { exportAs: 'f', hints: b.hints });
    const built = m.toBytes();
    assert.ok(WebAssembly.validate(built));
    const module = new WebAssembly.Module(built);
    const [section] = WebAssembly.Module.customSections(module, 'metadata.code.branch_hint');
    // One function (index 1, after the import) with one hint: its offset
    // from the body's start -- the local declarations (one entry: 2 × i32,
    // three bytes with its count) before the instructions -- a size of 1
    // and 0, unlikely.
    assert.deepEqual([...new Uint8Array(section)], [1, 1, 1, 3 + b.hints[0], 1, 0]);
    const { f } = /** @type {any} */ (new WebAssembly.Instance(module,
        { env: { ignored: ()=>0 } }).exports);
    assert.equal(f(1), 2);
    assert.equal(f(0), 3);
});

test('a branch marked unlikely is named in the branch-hint section, at its offset past the locals',
    ()=>{
        // (x) => x ? 7 : 5, its `if` marked unlikely and code put in before it afterwards,
        // as a region's register loads are.
        const m = new ModuleBuilder();
        const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
        const b = new Body().i32const(5).localSet(1);
        const at = b.length;
        b.localGet(0).unlikely().if(EMPTY).i32const(7).localSet(1).end().localGet(1);
        b.insert(at, new Body().i32const(0).drop());
        const body = b.toBytes();
        m.function(type, [ValType.i32], body, { exportAs: 'f', hints: b.hints });
        const bytes = m.toBytes();
        const module = new WebAssembly.Module(bytes);
        const [section] = WebAssembly.Module.customSections(module, 'metadata.code.branch_hint');
        // One function (index 0) with one hint: its offset, a size of 1, and 0 for unlikely.
        const [functions, index, hints, offset, size, value] = new Uint8Array(section);
        assert.deepEqual([functions, index, hints, size, value], [1, 0, 1, 1, 0]);
        // The offset counts the local declarations: one run, of one i32.
        assert.equal(body[offset - 3], 0x04, 'an if');
        const { f } = /** @type {any} */ (new WebAssembly.Instance(module).exports);
        assert.deepEqual([f(0), f(1)], [5, 7]);
    });

test('pieces put in at their places in one pass leave what inserting each, last first, does',
    ()=>{
        for (let seed = 1; seed <= 50; seed++)
        {
            // A seeded xorshift, so a failing case is the same again.
            let x = seed;
            const next = (/** @type {number} */ below)=>{
                x ^= x << 13;
                x ^= x >>> 17;
                x ^= x << 5;
                return (x >>> 0) % below;
            };
            // A body of nops with hinted branches, and pieces of drops and hinted ifs at
            // places in order, two sometimes at one place, past the copy by hand's 32
            // bytes sometimes: through one source body, and inserted one at a time.
            const main = ()=>{
                const b = new Body(1);
                for (let i = 0; i < 40; i++)
                {
                    if (next(5) === 0)
                    {
                        b.i32const(i).unlikely().if(EMPTY).end();
                    }
                    else
                    {
                        b.byte(0x01);
                    }
                }
                return b;
            };
            const start = x;
            const one = main();
            /** @type {{ at: number, body: Body }[]} */
            const pieces = [];
            for (let at = next(4); at < one.length; at += 1 + next(6))
            {
                const body = new Body();
                for (let k = next(40); k > 0; k--)
                {
                    if (next(7) === 0)
                    {
                        body.i32const(k).unlikely().if(EMPTY).end();
                    }
                    else
                    {
                        body.i32const(k).drop();
                    }
                }
                pieces.push({ at, body });
            }
            x = start;
            const many = main();
            // The source the pieces are written into, the last place's first.
            const source = new Body();
            const places = [];
            for (let k = pieces.length - 1; k >= 0; k--)
            {
                const from = source.length;
                const { body } = pieces[k];
                for (let i = 0; i < body.length; i++)
                {
                    if (body.hints.includes(i))
                    {
                        source.hints.push(source.length);
                    }
                    source.byte(body.buffer[i]);
                }
                places.unshift(pieces[k].at, from, source.length);
            }
            one.insertFrom(source, places);
            for (let k = pieces.length - 1; k >= 0; k--)
            {
                many.insert(pieces[k].at, pieces[k].body);
            }
            assert.deepEqual([...one.toBytes()], [...many.toBytes()], `seed ${seed}`);
            assert.deepEqual(one.hints, many.hints, `seed ${seed}`);
        }
    });

test('a body done with hands its buffer to the next as big, its bytes taken first', ()=>{
    const first = new Body(4096);
    for (let i = 0; i < 3000; i++)
    {
        first.byte(i & 0x7f);
    }
    const kept = first.toBytes();
    first.release();
    assert.equal(first.length, 0);
    const second = new Body(4096);
    for (let i = 0; i < 3000; i++)
    {
        second.byte(0x7f - (i & 0x7f));
    }
    assert.deepEqual(kept.subarray(0, 3), Uint8Array.of(0, 1, 2), 'taken bytes are a copy');
    assert.deepEqual(second.toBytes().subarray(0, 3), Uint8Array.of(0x7f, 0x7e, 0x7d));
    // Written again, a released body takes a buffer of its own.
    first.byte(5);
    assert.deepEqual([...first.toBytes()], [5, 0x0b]);
});

test('a body handed to a module is copied in and released; an encoded module takes no more', ()=>{
    /** @param {(m: ModuleBuilder, b: Body) => number} add */
    const built = add=>{
        const m = new ModuleBuilder();
        const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
        const reserved = m.reserveFunction(type);
        const b = new Body(256);
        for (let i = 0; i < 200; i++)
        {
            b.localGet(0).i32const(i).op(0x6a).localSet(0);
        }
        b.localGet(0);
        const index = add(m, b);
        m.function(type, [], new Body().localGet(0), { at: reserved, exportAs: 'echo' });
        m.exportFunction('sum', index);
        return { m, b, index };
    };
    const copied = built((m, b)=>m.function(m.types.length - 1, [], b.toBytes()));
    const handed = built((m, b)=>m.function(m.types.length - 1, [], b));
    assert.equal(handed.b.length, 0, 'the body handed over is released');
    assert.deepEqual([...handed.m.bodyOf(handed.index)], [...copied.m.bodyOf(copied.index)]);
    assert.equal(handed.m.bodyOf(handed.index).at(-1), 0x0b, 'its end put after it');
    const bytes = handed.m.toBytes();
    assert.deepEqual([...bytes], [...copied.m.toBytes()]);
    const { sum, echo } = /** @type {{ sum: (x: number) => number, echo: (x: number) => number }} */ (
        new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports);
    assert.equal(sum(1), 1 + 199 * 100);
    assert.equal(echo(7), 7);
    // Its bodies' buffer went to the next body: what used it again would be another's bytes.
    assert.throws(()=>handed.m.toBytes(), { message: 'encoder: a module encoded twice' });
    assert.throws(()=>handed.m.function(0, [], new Body()),
        { message: 'encoder: a function added to a module already encoded' });
    assert.throws(()=>new ModuleBuilder().function(0, [], new Body().block(EMPTY)),
        { message: 'encoder: block left open (1 deep)' });
});

test('an i64 constant is its signed LEB128 at any value', ()=>{
    for (const value of [0n, 1n, -1n, 63n, 64n, -64n, -65n, 0x7fffffffn, -0x80000000n,
        0x80000000n, -0x80000001n, 0xffffffffn, 1n << 62n, -(1n << 63n), (1n << 63n) - 1n])
    {
        const body = new Body().i64const(value);
        assert.deepEqual([...body.buffer.subarray(0, body.length)], [0x42, ...leb128s64(value)],
            String(value));
    }
});

test('a body with a block left open is refused with its depth', ()=>{
    const b = new Body().block(EMPTY).i32const(1).drop();
    assert.throws(()=>b.toBytes(), { message: 'encoder: block left open (1 deep)' });
    assert.throws(()=>new Body().end(), { message: 'encoder: end with no block open' });
    assert.throws(()=>new Body().else(), { message: 'encoder: else outside any if' });
    assert.throws(()=>new Body().v128const([1, 2, 3]), /sixteen bytes/);
});

test('imports index before functions, and the builder refuses the other order', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [], results: [] });
    m.function(type, [], new Body().toBytes());
    assert.throws(()=>m.importFunction('env', 'late', type), /imports come before functions/);

    const ordered = new ModuleBuilder();
    const t = ordered.type({ params: [], results: [ValType.i32] });
    const imported = ordered.importFunction('env', 'seven', t);
    assert.equal(imported, 0);
    const own = ordered.function(t, [], new Body().call(imported).i32const(1).op(0x6a).toBytes(),
        { exportAs: 'eight' });
    assert.equal(own, 1);
    const { eight } = /** @type {any} */ (instantiate(ordered, { env: { seven: ()=>7 } }));
    assert.equal(eight(), 8);
    assert.equal(ordered.type({ params: [], results: [ValType.i32] }), t, 'a type is deduplicated');
});

test('an imported table is called through, with a tail call where the engine has them', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
    m.importTable('env', 'table', 0);
    // f(x) = table[x](x + 1), as a tail call when possible.
    const body = new Body().localGet(0).i32const(1).op(0x6a).localGet(0);
    if (features().tailCalls)
    {
        body.returnCallIndirect(type, 0);
    }
    else
    {
        body.callIndirect(type, 0);
    }
    m.function(type, [], body.toBytes(), { exportAs: 'f' });
    const table = new WebAssembly.Table({ element: 'anyfunc', initial: 2 });
    const instance = new WebAssembly.Instance(new WebAssembly.Module(m.toBytes()),
        { env: { table } });
    const { f } = /** @type {any} */ (instance.exports);
    const doubler = new WebAssembly.Instance(new WebAssembly.Module(
        (()=>{
            const d = new ModuleBuilder();
            const t = d.type({ params: [ValType.i32], results: [ValType.i32] });
            d.function(t, [], new Body().localGet(0).i32const(2).op(0x6c).toBytes(),
                { exportAs: 'g' });
            return d.toBytes();
        })()), {}).exports.g;
    table.set(0, doubler);
    table.set(1, doubler);
    assert.equal(f(0), 2, 'table[0](1)');
    assert.equal(f(1), 4, 'table[1](2)');
    assert.throws(()=>m.table(1), /one table/);
    assert.throws(()=>new Body().op(/** @type {any} */ (undefined)), /no such opcode/);
});

test('atomic read-modify-writes on a shared memory answer the old value at every width', ()=>{
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: 1, max: 1, shared: true });
    const rmw = m.type({ params: [ValType.i32, ValType.i32], results: [ValType.i32] });
    const cas = m.type({ params: [ValType.i32, ValType.i32, ValType.i32],
        results: [ValType.i32] });
    for (const kind of ['add_i32', 'sub_i32_16', 'and_i32_8', 'or_i32', 'xor_i32', 'xchg_i32_8'])
    {
        m.function(rmw, [], new Body().localGet(0).localGet(1).atomic(kind).toBytes(),
            { exportAs: kind });
    }
    m.function(cas, [], new Body().localGet(0).localGet(1).localGet(2).atomic('cmpxchg_i32')
        .toBytes(), { exportAs: 'cmpxchg' });
    m.function(m.type({ params: [], results: [] }), [], new Body().atomicFence().toBytes(),
        { exportAs: 'fence' });
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const f = /** @type {any} */ (instantiate(m, { env: { memory } }));
    const view = new DataView(memory.buffer);
    view.setUint32(0, 10, true);
    assert.equal(f.add_i32(0, 5), 10);
    assert.equal(view.getUint32(0, true), 15);
    view.setUint16(8, 3, true);
    assert.equal(f.sub_i32_16(8, 5), 3);
    assert.equal(view.getUint16(8, true), 0xfffe, 'wraps at its width');
    view.setUint8(12, 0xf0);
    assert.equal(f.and_i32_8(12, 0x3c), 0xf0);
    assert.equal(view.getUint8(12), 0x30);
    assert.equal(f.or_i32(0, 0x100), 15);
    assert.equal(f.xor_i32(0, 0x10f), 0x10f);
    assert.equal(view.getUint32(0, true), 0);
    assert.equal(f.xchg_i32_8(12, 7), 0x30);
    assert.equal(f.cmpxchg(0, 0, 99), 0, 'expected value held: swapped');
    assert.equal(f.cmpxchg(0, 0, 5), 99, 'not held: left');
    assert.equal(view.getUint32(0, true), 99);
    f.fence();
    // A misaligned atomic traps where x86 would not: the emitter tests first.
    assert.throws(()=>f.add_i32(2, 1), WebAssembly.RuntimeError);
    assert.throws(()=>new Body().atomic('nand_i32'), /no such atomic/);
});

test('a second memory, memory64, read and written past 4 GiB beside the first', ifRoom(()=>{
    allowMemory64();
    const state = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const ram = memory64(2 ** 33, true);
    const high = 2 ** 32 + 0x1230;
    new DataView(ram.buffer).setUint32(high, 0xc0ffee, true);
    const m = new ModuleBuilder();
    m.importMemory('env', 'state', { min: 1, max: 1, shared: true });
    m.importMemory('env', 'ram', { min: 2 ** 17, max: 2 ** 17, shared: true, index64: true });
    const type = m.type({ params: [ValType.i64], results: [] });
    // state[0] = ram[a + 4]; ram[a + 8] = state[0] + 1
    m.function(type, [], new Body().i32const(0).localGet(0).load('i32', { offset: 4, memory: 1 })
        .store('i32')
        .localGet(0).i32const(0).load('i32').i32const(1).op(0x6a)
        .store('i32', { offset: 8, memory: 1 }).toBytes(), { exportAs: 'f' });
    /** @type {any} */ (instantiate(m, { env: { state, ram } })).f(BigInt(high - 4));
    assert.equal(new DataView(state.buffer).getUint32(0, true), 0xc0ffee);
    assert.equal(new DataView(ram.buffer).getUint32(high + 4, true), 0xc0ffef);
}));

test('a guest access in a wide window: the i32 address widened by the high local', ifRoom(()=>{
    allowMemory64();
    const ram = memory64(2 ** 33);
    const at = 2 ** 32 + 0x5000;
    new DataView(ram.buffer).setUint32(at, 0x1234567, true);
    const m = new ModuleBuilder();
    m.importMemory('env', 'state', { min: 1 });
    m.importMemory('env', 'ram', { min: 2 ** 17, max: 2 ** 17, index64: true });
    const type = m.type({ params: [ValType.i32, ValType.i64], results: [ValType.i32] });
    // ram[a + 4] = ram[a] + 1 (i32); ram[a + 16] as v128 = ram[a] as v128; answers ram[a]
    const b = new Body();
    b.guest = { memory: 1, whole: 1, scratch: t=>(t === ValType.i32 ? 2 : 3) };
    b.localGet(0).localGet(0).load('i32', { guest: true }).i32const(1).op(0x6a)
        .store('i32', { offset: 4, guest: true })
        .localGet(0).localGet(0).loadV128({ guest: true }).storeV128({ offset: 16, guest: true })
        .localGet(0).load('i32', { guest: true });
    m.function(type, [ValType.i32, ValType.v128], b.toBytes(), { exportAs: 'f' });
    const state = new WebAssembly.Memory({ initial: 1 });
    const { f } = /** @type {any} */ (instantiate(m, { env: { state, ram } }));
    assert.equal(f(at % 2 ** 32, 2n ** 32n), 0x1234567);
    const view = new DataView(ram.buffer);
    assert.equal(view.getUint32(at + 4, true), 0x1234568);
    assert.equal(view.getUint32(at + 20, true), 0x1234568, 'the vector went past 4 GiB too');
    assert.equal(new Body().load('i32', { guest: true }).length, 3,
        'a 4 GiB window\'s guest access is a plain one');
}));

test('a wide window\'s lane and zero-extending accesses: as they are where the engine reads them, '
    + 'else their scalar forms, the same bytes either way', ifRoom(()=>{
    allowMemory64();
    const ram = memory64(2 ** 33);
    const at = 2 ** 32 + 0x7000;
    const source = Uint8Array.from({ length: 16 }, (_, i)=>0xa0 + i);
    // movss's load, movsd's, pinsrd's lane load and pextrq's lane store, past 4 GiB.
    const forms = [[92, 2], [93, 3], [86, 2], [91, 3]];
    /** @param {boolean} lanes */
    const built = lanes=>{
        const m = new ModuleBuilder();
        m.importMemory('env', 'state', { min: 1 });
        m.importMemory('env', 'ram', { min: 2 ** 17, max: 2 ** 17, index64: true });
        const type = m.type({ params: [ValType.i32, ValType.i64], results: [] });
        const b = new Body();
        b.guest = { memory: 1, whole: 1, lanes,
            scratch: t=>(t === ValType.v128 ? 2 : t === ValType.i32 ? 3 : 4) };
        for (const [index, [opcode, align]] of forms.entries())
        {
            const lane = opcode === 92 || opcode === 93 ? undefined : 0;
            const store = opcode === 91;
            if (!store)
            {
                b.i32const(index * 16);
            }
            b.localGet(0);
            if (lane !== undefined)
            {
                b.v128const(store ? source : new Array(16).fill(0x55));
            }
            b.simdMem(opcode, { align, offset: store ? 32 : 0, lane, guest: true });
            if (!store)
            {
                b.storeV128();
            }
        }
        m.function(type, [ValType.v128, ValType.i32, ValType.i64], b.toBytes(), { exportAs: 'f' });
        return /** @type {any} */ (instantiate(m, { env: { state, ram } })).f;
    };
    const state = new WebAssembly.Memory({ initial: 1 });
    const answers = [];
    const view = new Uint8Array(ram.buffer);
    for (const lanes of [true, false])
    {
        view.set(source, at);
        view.fill(0, at + 32, at + 48);
        new Uint8Array(state.buffer).fill(0);
        built(lanes)(at % 2 ** 32, BigInt(at - at % 2 ** 32));
        answers.push([...new Uint8Array(state.buffer, 0, 48), ...view.subarray(at + 32, at + 48)]);
    }
    const lane = (/** @type {number} */ size, /** @type {number} */ rest)=>[
        ...source.subarray(0, size), ...new Array(16 - size).fill(rest)];
    assert.deepEqual(answers[0], [...lane(4, 0), ...lane(8, 0), ...lane(4, 0x55),
        ...lane(8, 0)], 'as they are');
    assert.deepEqual(answers[1], answers[0], 'the scalar forms');
    /** A movss load's wasm bytes, @param {boolean} lanes */
    const movss = lanes=>{
        const b = new Body();
        b.guest = { memory: 1, whole: 1, scratch: ()=>2, lanes };
        return b.localGet(0).simdMem(92, { align: 2, offset: 0, guest: true }).length;
    };
    assert.ok(movss(true) < movss(false) - 16, `the access alone: ${movss(true)} bytes`
        + ` against ${movss(false)}`);
}));

test('a guest access goes through the frame table by its address and its displacement', ()=>{
    // RAM from 0x10000; the table at 0 (a dword per 64 KiB frame); the frame
    // of guest address 0x10000 moved 0x20000 up. A read at 0xfff8 + 0x10 lands
    // in that frame, though its address alone lies in the frame below.
    const memory = new WebAssembly.Memory({ initial: 8 });
    const view = new DataView(memory.buffer);
    const base = 0x10000;
    view.setUint32(4, 0x20000, true);
    view.setUint32(base + 0x30008, 0xaabbccdd, true);
    view.setUint32(base + 0x10008, 0x11111111, true);
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: 1 });
    const type = m.type({ params: [ValType.i32, ValType.i32], results: [ValType.i32] });
    const body = new Body();
    body.frames = { at: 0, base, address: ()=>2, scratch: ()=>3, armed: -1 };
    body.localGet(0).load('i32', { offset: base + 0x10, guest: true });
    const store = new Body();
    store.frames = { at: 0, base, address: ()=>2, scratch: ()=>3, armed: -1 };
    store.localGet(0).localGet(1).store('i32', { offset: base + 0x10, guest: true })
        .i32const(0);
    m.function(type, [ValType.i32, ValType.i32], body.toBytes(), { exportAs: 'read' });
    m.function(type, [ValType.i32, ValType.i32], store.toBytes(), { exportAs: 'write' });
    const { read, write } = /** @type {any} */ (instantiate(m, { env: { memory } }));
    assert.equal(read(0xfff8, 0) >>> 0, 0xaabbccdd);
    write(0xfffc, 7);
    assert.equal(view.getUint32(base + 0x3000c, true), 7, 'written where the frame lies');
    assert.equal(view.getUint32(base + 0x1000c, true), 0, 'not at its own address');
});

// The process's range's addresses are written for a range at 0 and moved as the module is
// loaded (`withRangeAt`): an offset and a constant, in a body another was inserted into.
test('placed addresses are five-byte LEB128 whose places a module lists, moved when loaded',
    ()=>{
        const memory = new WebAssembly.Memory({ initial: 2 });
        const m = new ModuleBuilder();
        m.importMemory('env', 'memory', { min: 2 });
        const type = m.type({ params: [], results: [ValType.i32] });
        const b = new Body();
        // (load [0 + placed 8]) + placed 16, a nop inserted before both.
        b.i32const(0).load('i32', { offset: { place: 8 } }).i32const({ place: 16 })
            .op(0x6a);
        b.insert(0, new Body().nop());
        m.exportFunction('f', m.function(type, [], b));
        const bytes = m.toBytes();
        assert.equal(placesOf(bytes).length, 2, 'both listed');
        const words = new Int32Array(memory.buffer);
        words[8 / 4] = 1;
        words[(8 + 0x1000) / 4] = 100;
        /** @param {Uint8Array} module */
        const run = module=>/** @type {any} */ (new WebAssembly.Instance(
            new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (module)),
            { env: { memory } }).exports).f();
        assert.equal(run(bytes), 1 + 16, 'at 0, as written');
        const before = bytes.slice();
        assert.equal(withRangeAt(bytes, 0x1000, run), 100 + 16 + 0x1000, 'moved by its place');
        assert.deepEqual(bytes, before, 'moved back, where they lay');
    });

// A placed address is under 2 GiB, what its five bytes hold signed or not: one moved past it
// would be cut to its low bits and read or written elsewhere.
test('a placed address moved past 2 GiB is refused, naming it, and the bytes are left as they'
    + ' were', ()=>{
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: 1 });
    const type = m.type({ params: [], results: [ValType.i32] });
    m.exportFunction('f', m.function(type, [], new Body().i32const({ place: 0x10 })));
    const bytes = m.toBytes();
    const before = bytes.slice();
    let used = false;
    assert.throws(()=>withRangeAt(bytes, 2 ** 31 - 0x10, ()=>{
        used = true;
    }), /0x10 at byte \d+, moved by 0x7ffffff0, lies past 2 GiB/);
    assert.equal(used, false, 'nothing compiled from cut addresses');
    assert.deepEqual(bytes, before);
    assert.doesNotThrow(()=>withRangeAt(bytes, 2 ** 31 - 0x11, ()=>{}), 'the last byte under it');
});
