/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Body, EMPTY, ModuleBuilder, RANGE_IMPORT, ValType, leb128s32, leb128s64,
    leb128u, moduleBuilder, trimBodyBuffers } from './encoder.js';
import { ifRoom } from '../testing/memory64.js';
import { features, memory64 } from './features.js';
import { random } from '../testing/sequences.js';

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

test('a br_table goes where it said for every index, its ends to the fallback not written', ()=>{
    // Eight blocks, each told by the number after its end; the last is the fallback's.
    const FALLBACK = 7;
    const next = random(0x7ab1e);
    let shorter = 0;
    for (let round = 0; round < 200; round++)
    {
        const inside = Array.from({ length: next() * 12 | 0 }, ()=>next() * 8 | 0);
        const ends = [0, 0].map(()=>new Array(next() * 90 | 0).fill(FALLBACK));
        const depths = [...ends[0], ...inside, ...ends[1]];
        const m = new ModuleBuilder();
        const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
        const b = new Body();
        for (let k = 0; k < 8; k++)
        {
            b.block(EMPTY);
        }
        b.localGet(0);
        const before = b.length;
        b.brTable(depths, FALLBACK);
        const size = b.length - before;
        assert.ok(size <= 3 + depths.length + Number(depths.length > 127), `${size} bytes`);
        assert.ok(size <= 8 + inside.length + 3, `${size} bytes for ${inside.length} inside`);
        shorter += Number(size < 3 + depths.length);
        for (let k = 0; k < 8; k++)
        {
            b.end().i32const(k).return();
        }
        b.unreachable();
        m.function(type, [], b.toBytes(), { exportAs: 'pick' });
        const { pick } = /** @type {any} */ (instantiate(m));
        for (const index of [-1, -0x80000000, 0x7fffffff,
            ...Array.from({ length: depths.length + 3 }, (_, i)=>i)])
        {
            assert.equal(pick(index), depths[index] ?? FALLBACK, `${index} of ${depths}`);
        }
    }
    assert.ok(shorter > 150, `${shorter}`);
});

test('an if of a branch alone is a br_if, and one with more in it stays', ()=>{
    /** @param {(b: Body) => void} write */
    const bytesOf = write=>{
        const b = new Body();
        write(b);
        return [...b.toBytes()];
    };
    const plain = bytesOf(b=>b.block(EMPTY).localGet(0).brIf(0).end());
    assert.deepEqual(bytesOf(b=>b.block(EMPTY).localGet(0).if(EMPTY).br(1).end().end()), plain);
    // Three deep the branch passes the others by as well.
    assert.deepEqual(bytesOf(b=>b.block().block().localGet(0).if(EMPTY).br(2).end().end().end()),
        bytesOf(b=>b.block().block().localGet(0).brIf(1).end().end()));
    const kept = [
        (/** @type {Body} */ b)=>b.localGet(0).if(EMPTY).br(0).end(), // out of itself
        (/** @type {Body} */ b)=>b.localGet(0).if(EMPTY).i32const(1).localSet(0).br(1).end(),
        (/** @type {Body} */ b)=>b.localGet(0).if(EMPTY).br(1).else().end(),
        (/** @type {Body} */ b)=>b.localGet(0).if(EMPTY).nop().br(1).end(),
        // Its length was read inside: a place there is held by someone.
        (/** @type {Body} */ b)=>{
            b.localGet(0).if(EMPTY);
            assert.ok(b.length > 0);
            b.br(1).end();
        },
    ];
    for (const [k, write] of kept.entries())
    {
        const bytes = bytesOf(b=>{
            b.block(EMPTY);
            write(b);
            b.end();
        });
        assert.ok(bytes.includes(0x04) && !bytes.includes(0x0d), `case ${k}: ${bytes}`);
    }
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
    m.exportFunction('again', m.importFunction('env', 'ignored', type));
    // f(x) = x ? 2 : 3, the if hinted unlikely; a register load put in ahead
    // of it afterwards, as the region emitter's deferred loads are.
    const source = new Body().localGet(0).unlikely().if(ValType.i32).i32const(2).else().i32const(3)
        .end();
    const at = source.hints[0];
    const b = new Body().i32const(0).localSet(1).span(source, source.length);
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

test('a module imports the functions it calls, exports or puts in its table, and no other', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
    const fields = ['a', 'b', 'c', 'd', 'e', 'f'];
    const [, b, , d, e, f] = fields.map(field=>m.importFunction('env', field, type));
    m.table(1);
    const after = m.reserveFunction(type);
    // g(x) = d(after(x)), after(x) = b(x) + 1.
    m.function(type, [], new Body().localGet(0).call(after).call(d), { exportAs: 'g' });
    m.function(type, [], new Body().localGet(0).call(b).i32const(1).op(0x6a), { at: after });
    m.exportFunction('e', e);
    m.element(0, [f]);
    m.exportTable('table');
    const module = new WebAssembly.Module(m.toBytes());
    assert.deepEqual(WebAssembly.Module.imports(module).map(({ name })=>name),
        ['b', 'd', 'e', 'f']);
    const env = Object.fromEntries(fields.map((field, i)=>[field,
        (/** @type {number} */ x)=>x * 10 + i]));
    const { g, e: again, table } = /** @type {any} */ (
        new WebAssembly.Instance(module, { env }).exports);
    assert.deepEqual([g(2), again(2), table.get(0)(2)], [(21 + 1) * 10 + 3, 24, 25]);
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
        const out = m.layout(b).span(b, at).i32const(0).drop();
        m.finishLayout(b, out);
        const fn = m.function(type, [ValType.i32], out, { exportAs: 'f' });
        assert.throws(()=>m.function(type, [], new Body(), { hints: [0] }), /its own hints/);
        const body = m.bodyOf(fn).slice();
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
            // places in order. A hint at a shared place follows every insertion there.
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
            for (let at = next(4); at < one.length; at += next(6))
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
            const m = new ModuleBuilder();
            const out = m.layout(one);
            for (const { at, body } of pieces)
            {
                out.span(one, at);
                out.span(body, body.length);
            }
            out.span(one, one.length);
            const bytes = [...many.toBytes()];
            let hints = many.hints;
            for (let k = pieces.length - 1; k >= 0; k--)
            {
                const { at, body } = pieces[k];
                bytes.splice(at, 0, ...body.buffer.subarray(0, body.length));
                hints = [...hints.filter(h=>h < at), ...body.hints.map(h=>h + at),
                    ...hints.filter(h=>h >= at).map(h=>h + body.length)];
            }
            assert.deepEqual([...out.toBytes()], bytes, `seed ${seed}`);
            assert.deepEqual(out.hints, hints, `seed ${seed}`);
        }
    });

test('a body done with hands its buffer to the next as big, its bytes taken first', ()=>{
    const first = new Body(4096);
    for (let i = 0; i < 3000; i++)
    {
        first.look().byte(i & 0x7f);
    }
    const kept = first.toBytes();
    first.release();
    assert.equal(first.length, 0);
    const second = new Body(4096);
    for (let i = 0; i < 3000; i++)
    {
        second.look().byte(0x7f - (i & 0x7f));
    }
    assert.deepEqual(kept.subarray(0, 3), Uint8Array.of(0, 1, 2), 'taken bytes are a copy');
    assert.deepEqual(second.toBytes().subarray(0, 3), Uint8Array.of(0x7f, 0x7e, 0x7d));
    // Written again, a released body takes a buffer of its own.
    first.look().byte(5);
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

test('a guest access in a space past 4 GiB: its frame found by the whole address', ()=>{
    // RAM from 0; the table at 0x10000, a dword a frame of an 8 GiB space; the frame of
    // 4 GiB + 0x30000 at 0x20000 (a delta of the low half: -0x10000), the one 4 GiB below
    // it unmapped. Each access's i32 is the whole address's low half (`Body.space`).
    const memory = new WebAssembly.Memory({ initial: 10 });
    const view = new DataView(memory.buffer);
    const table = 0x10000;
    const whole = 2 ** 32 + 0x30008;
    view.setUint32(table + Math.floor(whole / 0x10000) * 4, -0x10000 >>> 0, true);
    view.setUint32(table + 3 * 4, 0x40001, true);
    view.setUint32(0x20008, 0xaabbccdd, true);
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: 1 });
    const type = m.type({ params: [ValType.i32, ValType.i64], results: [ValType.i32] });
    const body = new Body();
    body.frames = { at: table, base: 0, address: ()=>2, scratch: ()=>3, armed: -1 };
    // An 8 GiB space's 2^17 entries, as a byte offset's mask.
    body.space = { whole: 1, frameMask: (2 ** 17 - 1) * 4, low: false };
    // [a] + 1 into [a + 4]; answers [a]
    body.localGet(0).localGet(0).load('i32', { guest: true }).i32const(1).op(0x6a)
        .store('i32', { offset: 4, guest: true })
        .localGet(0).load('i32', { guest: true });
    m.function(type, [ValType.i32, ValType.i32], body.toBytes(), { exportAs: 'f' });
    const { f } = /** @type {any} */ (instantiate(m, { env: { memory } }));
    assert.equal(f(whole % 2 ** 32, BigInt(whole)) >>> 0, 0xaabbccdd);
    assert.equal(view.getUint32(0x2000c, true), 0xaabbccde, 'written where the frame lies');
    const narrow = new Body();
    narrow.frames = { at: table, base: 0, address: ()=>2, scratch: ()=>3, armed: -1 };
    const wide = new Body();
    wide.frames = narrow.frames;
    wide.space = body.space;
    assert.ok(narrow.i32const(0).frameSlot().length < wide.i32const(0).frameSlot().length,
        'a 4 GiB space\'s index is its address\'s alone');
});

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

// The process's range's addresses are offsets from its place, which the instance is given as
// the module's first global (`RANGE_GLOBAL`): an offset and a constant, in a body another was
// inserted into; one module, compiled once, for every place.
test('a store\'s value pushed alone goes over its frame\'s delta with no local between', ()=>{
    const DELTA = 5;
    const frames = { at: 0, base: 0, address: ()=>6, scratch: ()=>7, armed: DELTA };
    /** @param {(b: Body) => void} value */
    const stored = value=>{
        const b = new Body();
        b.frames = frames;
        b.localGet(0);
        value(b);
        return [...b.store('i32', { guest: true }).bytes];
    };
    const delta = [0x20, DELTA, 0x6a];
    const store = [0x36, 2, 0];
    assert.deepEqual(stored(b=>b.localGet(300)),
        [0x20, 0, ...delta, 0x20, 0xac, 0x02, ...store]);
    assert.deepEqual(stored(b=>b.i32const(-65536)),
        [0x20, 0, ...delta, 0x41, 0x80, 0x80, 0x7c, ...store]);
    const parked = [0x21, 7, ...delta, 0x20, 7, ...store];
    assert.deepEqual(stored(b=>b.localGet(1).localGet(2).op(0x6a)),
        [0x20, 0, 0x20, 1, 0x20, 2, 0x6a, ...parked], 'a sum is parked');
    assert.deepEqual(stored(b=>b.op(0x6a).localSet(1).localGet(1)),
        [0x20, 0, 0x6a, 0x22, 1, ...parked], 'a tee\'s value is not a push alone');
});

test('placed addresses read where the range lies from the first global, one module for every '
    + 'place', ()=>{
    const memory = new WebAssembly.Memory({ initial: 2 });
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: 2 });
    m.importGlobal(RANGE_IMPORT.module, RANGE_IMPORT.field, ValType.i32, false);
    const type = m.type({ params: [], results: [ValType.i32] });
    const b = new Body();
    // (load [0 + placed 8]) + placed 16, a nop inserted before both.
    b.i32const(0).load('i32', { offset: { place: 8 } }).i32const({ place: 16 })
        .op(0x6a);
    const out = m.layout(b).nop();
    m.finishLayout(b, out);
    m.exportFunction('f', m.function(type, [], out));
    const module = new WebAssembly.Module(m.toBytes());
    const words = new Int32Array(memory.buffer);
    words[8 / 4] = 1;
    words[(8 + 0x1000) / 4] = 100;
    /** @param {number} at */
    const run = at=>/** @type {any} */ (new WebAssembly.Instance(module, { env: { memory,
        [RANGE_IMPORT.field]: new WebAssembly.Global({ value: 'i32', mutable: false }, at) } })
        .exports).f();
    assert.equal(run(0), 1 + 16, 'at 0, as written');
    assert.equal(run(0x1000), 100 + 16 + 0x1000, 'at its place');
});

// A body that reads the range in a module whose first global is something else would read
// that global as the range's place.
test('a body reading the range\'s place goes only into a module that imports it first', ()=>{
    const m = new ModuleBuilder();
    m.importGlobal('env', 'stateBase', ValType.i32, false);
    m.importGlobal(RANGE_IMPORT.module, RANGE_IMPORT.field, ValType.i32, false);
    const type = m.type({ params: [], results: [ValType.i32] });
    assert.throws(()=>m.function(type, [], new Body().i32const({ place: 4 })), /RANGE_GLOBAL/);
    assert.doesNotThrow(()=>m.function(type, [], new Body().i32const(4)), 'nor any other body');
});

/** A memory64 of 8 GiB with nothing of a body's but `memory`, and the body's scratch locals. */
const WIDE = 2 ** 33;

test('in a memory64 an address the code made is widened, from the range where it is placed',
    ifRoom(()=>{
        const memory = memory64(WIDE);
        const view = new DataView(memory.buffer);
        // The range past 4 GiB: [range + 8] read, [range + 16] = it + 1, a byte stored at an
        // absolute address by a body not placed, and an atomic add there.
        const range = 2 ** 32 + 0x30000;
        view.setUint32(range + 8, 41, true);
        const m = new ModuleBuilder();
        m.importMemory('env', 'memory', { min: WIDE / 65536, index64: true });
        m.importGlobal(RANGE_IMPORT.module, RANGE_IMPORT.field, ValType.i64, false);
        const type = m.type({ params: [], results: [ValType.i32] });
        const placed = new Body();
        placed.memory64 = { ranged: true, scratch: held=>(held === ValType.i32 ? 0 : 1) };
        placed.i32const({ place: 16 }).i32const(0).load('i32', { offset: { place: 8 } })
            .i32const(1).op(0x6a).store('i32')
            .i32const({ place: 24 }).i32const(5).atomic('add_i32')
            .drop().i32const(0).load('i32', { offset: { place: 16 } });
        m.exportFunction('placed', m.function(type, [ValType.i32, ValType.i64], placed));
        const plain = new Body();
        plain.memory64 = { ranged: false, scratch: ()=>0 };
        plain.i32const(0x1000).i32const(0xab).store('i32_8', { offset: 2 ** 32 + 0x20 })
            .i32const(0);
        m.exportFunction('plain', m.function(type, [ValType.i32], plain));
        const { placed: runPlaced, plain: runPlain } = /** @type {any} */ (instantiate(m, {
            env: { memory, [RANGE_IMPORT.field]: new WebAssembly.Global({ value: 'i64',
                mutable: false }, BigInt(range)) } }));
        assert.equal(runPlaced(), 42);
        assert.equal(view.getUint32(range + 24, true), 5, 'the atomic at its place');
        runPlain();
        assert.equal(view.getUint8(2 ** 32 + 0x1020), 0xab, 'an absolute offset past 4 GiB');
    }));

test('in a memory64 a guest access adds its frame\'s 8-byte delta, a 32-bit address and a'
    + ' space\'s whole one alike', ifRoom(()=>{
    const memory = memory64(WIDE);
    const view = new DataView(memory.buffer);
    const table = 0x10000;
    // 32-bit: address 0x50008's frame at 6 GiB. Space: 4 GiB + 0x30008's at 5 GiB.
    const low = 0x50008;
    const whole = 2 ** 32 + 0x30008;
    const entry = (/** @type {number} */ address, /** @type {number} */ place)=>view
        .setBigInt64(table + Math.floor(address / 0x10000) * 8,
            BigInt(place - address + address % 0x10000), true);
    entry(low, 6 * 2 ** 30);
    entry(whole, 5 * 2 ** 30);
    view.setUint32(6 * 2 ** 30 + 8, 0x11223344, true);
    view.setUint32(5 * 2 ** 30 + 8, 0xaabbccdd, true);
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: WIDE / 65536, index64: true });
    const type = m.type({ params: [ValType.i32, ValType.i64], results: [ValType.i32] });
    for (const [name, space] of /** @type {const} */ ([['narrow', false], ['wide', true]]))
    {
        const body = new Body();
        body.frames = { at: table, base: 0, address: ()=>2, scratch: ()=>3, armed: -1 };
        body.memory64 = { ranged: false, scratch: ()=>3 };
        body.space = space ? { whole: 1, frameMask: (2 ** 17 - 1) * 8, low: false } : null;
        // [a] + 1 into [a + 4]; answers [a]
        body.localGet(0).localGet(0).load('i32', { guest: true }).i32const(1).op(0x6a)
            .store('i32', { offset: 4, guest: true })
            .localGet(0).load('i32', { guest: true });
        m.exportFunction(name, m.function(type, [ValType.i32, ValType.i32], body));
    }
    const { narrow, wide } = /** @type {any} */ (instantiate(m, { env: { memory } }));
    assert.equal(narrow(low, 0n) >>> 0, 0x11223344);
    assert.equal(view.getUint32(6 * 2 ** 30 + 12, true), 0x11223345, 'where its frame lies');
    assert.equal(wide(whole % 2 ** 32, BigInt(whole)) >>> 0, 0xaabbccdd);
    assert.equal(view.getUint32(5 * 2 ** 30 + 12, true), 0xaabbccde, 'where its frame lies');
}));

test('in a memory64 a bulk copy and fill take places and a widened length', ifRoom(()=>{
    const memory = memory64(WIDE);
    const bytes = new Uint8Array(memory.buffer);
    const from = 5 * 2 ** 30;
    const to = 6 * 2 ** 30 + 3;
    bytes.set([1, 2, 3, 4], from);
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: WIDE / 65536, index64: true });
    const type = m.type({ params: [ValType.i64, ValType.i64], results: [] });
    const body = new Body();
    body.memory64 = { ranged: false, scratch: ()=>2 };
    body.localGet(0).localGet(1).i32const(4).memoryCopy()
        .localGet(0).i64const(4n).byte(0x7c).i32const(9).i32const(2).memoryFill();
    m.exportFunction('f', m.function(type, [], body));
    /** @type {any} */ (instantiate(m, { env: { memory } })).f(BigInt(to), BigInt(from));
    assert.deepEqual([...bytes.subarray(to, to + 6)], [1, 2, 3, 4, 9, 9]);
}));

test('idle body buffers have a byte ceiling across all sizes and never include a live body',
    ()=>{
        trimBodyBuffers();
        const active = new Body(4096);
        active.byte(7);
        // Five at once to exercise both the per-size count and the largest class. The least a
        // body has is 8 KB.
        for (let size = 128; size <= 1 << 20; size *= 2)
        {
            const bodies = Array.from({ length: 5 }, ()=>new Body(size));
            for (const body of bodies)
            {
                body.release();
            }
        }
        assert.equal(trimBodyBuffers(), 4 * (2 * 128 * 1024 - 8192));
        assert.equal(trimBodyBuffers(), 0);
        assert.deepEqual([...active.toBytes()], [7, 0x0b]);
        active.release();
        const reused = new Body(4096);
        assert.equal(trimBodyBuffers(), 0, 'a borrowed buffer is no longer idle');
        reused.release();
        assert.equal(trimBodyBuffers(), 8192);
        new Body(1024 * 1024).release();
        assert.equal(trimBodyBuffers(), 0, 'a large batch leaves no spare');
    });

/** A seeded xorshift: `next(below)` an integer under `below`, the same again for a seed. */
function seeded(/** @type {number} */ seed){
    let x = seed;
    return (/** @type {number} */ below)=>{
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        return (x >>> 0) % below;
    };
}

/**
 * A batch's module as the region emitter makes one: hundreds of functions, a body each
 * written from a guess at its size, with pieces put in at its end (`layout`), some
 * written into an index reserved before (a region calling itself), named and exported.
 *
 * @param {number} seed @param {number} regions
 */
function batchModule(seed, regions){
    const next = seeded(seed);
    const m = new ModuleBuilder();
    const type = m.type({ params: [ValType.i32], results: [] });
    for (let r = 0; r < regions; r++)
    {
        const at = next(3) === 0 ? m.reserveFunction(type) : undefined;
        // Most regions come to tens of kilobytes, a few to hundreds.
        const size = next(20) === 0 ? 100_000 + next(150_000) : 2_000 + next(50_000);
        const b = m.draft(Math.min(1 << 16, 2 ** Math.ceil(Math.log2(Math.max(64,
            size / 4)))));
        while (b.length < size)
        {
            if (next(50) === 0)
            {
                b.i32const(next(1 << 20)).unlikely().if(EMPTY).end();
            }
            else
            {
                b.look().localGet(next(3)).i32const(next(1 << 20)).op(0x6a).localSet(next(3));
            }
        }
        const out = m.layout(b);
        m.finishLayout(b, out);
        for (let k = next(8); k > 0; k--)
        {
            for (let i = next(200); i > 0; i--)
            {
                out.look().i32const(i).drop();
            }
        }
        const index = m.function(type, [ValType.i32, ValType.i32, ValType.i64], out,
            at === undefined ? {} : { at });
        m.exportFunction(`r${r}`, index);
        m.nameFunction(index, `r${r.toString(16).padStart(8, '0')}`);
    }
    return m;
}

/**
 * The typed arrays `run` makes with a buffer of their own, counted by wrapping the
 * global constructor the encoder reaches: their count, bytes and largest.
 *
 * @template T @param {() => T} run
 */
function allocations(run){
    const real = Uint8Array;
    const made = { buffers: 0, bytes: 0, largest: 0, sizes: /** @type {number[]} */ ([]) };
    globalThis.Uint8Array = new Proxy(real, {
        construct(target, args){
            const array = Reflect.construct(target, args);
            if (!(args[0] instanceof ArrayBuffer || args[0] instanceof SharedArrayBuffer))
            {
                made.buffers++;
                made.bytes += array.byteLength;
                made.largest = Math.max(made.largest, array.byteLength);
                made.sizes.push(array.byteLength);
            }
            return array;
        },
    });
    try
    {
        return { result: run(), made };
    }
    finally
    {
        globalThis.Uint8Array = real;
    }
}

test('a batch\'s module is made with its own bytes and little beside them', ()=>{
    trimBodyBuffers();
    // A worker's second batch: its spare buffers are the first one's.
    batchModule(7, 400).toBytes(128);
    const { result: module, made } = allocations(()=>batchModule(7, 400).toBytes(128));
    assert.ok(WebAssembly.validate(module), 'the batch module is valid');
    const beside = made.bytes - (module.length + 128);
    const report = `${made.buffers} buffers, ${made.bytes} bytes for a ${module.length}-byte`
        + ` module: ${beside} beside it (${(beside / module.length).toFixed(2)}x), the largest`
        + ` ${made.largest}`;
    console.log(report);
    // Beside the module, the chunks its bodies are copied into and the buffers its biggest
    // bodies grew through: no buffer grows with the batch (it was 2.95x, up to 16 MiB), and
    // none passes the longest body, of 250 KB here, and the room for its fixups.
    assert.ok(beside <= module.length * 1.3, report);
    assert.ok(made.sizes.filter(size=>size !== module.length + 128)
        .every(size=>size <= 300 * 1024), report);
    trimBodyBuffers();
});

/**
 * A module of every kind of part, at random: memories of either width, imported or own
 * table, globals, functions written as bodies or as bytes, past the biggest buffer a body
 * spares, reserved and written later, hints, names, exports and elements.
 *
 * @param {number} seed @param {boolean} [prepared]
 */
function randomModule(seed, prepared = false){
    const next = seeded(seed);
    let m = new ModuleBuilder();
    const types = Array.from({ length: 1 + next(4) }, ()=>m.type({
        params: Array.from({ length: next(4) },
            ()=>[ValType.i32, ValType.i64, ValType.f64][next(3)]),
        results: next(2) === 0 ? [] : [ValType.i32] }));
    if (next(2) === 0)
    {
        m.importGlobal(RANGE_IMPORT.module, RANGE_IMPORT.field, ValType.i32, false);
    }
    m.importMemory('env', 'memory', { min: 1 + next(100), ...(next(2) === 0 ? {} : {
        max: 200, shared: true }), index64: next(2) === 0 });
    for (let k = next(3); k > 0; k--)
    {
        m.importFunction('env', `f${k}`, types[next(types.length)]);
    }
    if (prepared)
    {
        const prefix = m.preparedImports();
        m = new ModuleBuilder();
        m.useImports(prefix);
    }
    if (next(2) === 0)
    {
        m.importTable('env', 'table', 1 + next(1000));
    }
    else
    {
        m.table(1 + next(1000));
    }
    for (let k = next(3); k > 0; k--)
    {
        m.global(ValType.i32, next(2) === 0, next(1 << 30));
    }
    const reserved = [];
    for (let k = 1 + next(40); k > 0; k--)
    {
        const typeIndex = types[next(types.length)];
        if (next(4) === 0)
        {
            reserved.push(m.reserveFunction(typeIndex));
            continue;
        }
        // Raw bytes: the layout never reads a body, and a big one spans the bodies' buffers.
        const length = next(10) === 0 ? 100_000 + next(300_000) : next(3000);
        const b = new Body(1 << next(12));
        for (let i = 0; i < length; i++)
        {
            if (next(500) === 0)
            {
                b.hint(b.length);
            }
            b.look().byte(next(256));
        }
        const locals = Array.from({ length: next(12) }, ()=>[ValType.i32, ValType.i64][next(2)]);
        const at = next(5) === 0 && reserved.length > 0 ? reserved.pop() : undefined;
        const { hints } = b;
        const whole = next(2) === 0;
        const index = m.function(typeIndex, locals, whole ? b : b.toBytes(),
            { ...(whole ? {} : { hints }), ...(next(3) === 0 ? { exportAs: `e${k}` } : {}),
                ...(at === undefined ? {} : { at }) });
        if (next(2) === 0)
        {
            m.nameFunction(index, `n${k}`);
        }
        if (next(4) === 0)
        {
            m.element(next(100), [index, index]);
        }
    }
    m.exportTable('table');
    return m.toBytes(next(3) === 0 ? 0 : 128);
}

// The digest of the modules the encoder made when every body was copied into one buffer
// that doubled as it grew: the layout of the bodies' buffers changes no byte of a module.
// Made again when a module began to leave out the imports it does not call.
test('a module\'s bytes are what they were before the bodies\' buffer changed', async()=>{
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256');
    for (let seed = 1; seed <= 60; seed++)
    {
        const bytes = randomModule(seed);
        assert.deepEqual(randomModule(seed, true), bytes, `prepared imports at seed ${seed}`);
        hash.update(bytes);
    }
    hash.update(batchModule(3, 60).toBytes(128));
    assert.equal(hash.digest('hex'),
        '5ff30dc40b35157099523902cd69dd5075c17eabb7514acbbeab33750b8b263f');
});

test('a layout keeps its bytes through chunk growth and other functions until encoding', ()=>{
    /** @param {boolean} layout */
    const build = layout=>{
        const m = new ModuleBuilder();
        const type = m.type({ params: [], results: [ValType.i32] });
        const next = seeded(107);
        const first = m.reserveFunction(type);
        const source = new Body().i32const(1).unlikely().if(ValType.i32)
            .i32const(17).else().i32const(23).end();
        const out = layout ? m.layout(source) : new Body();
        // Another function can be stored while a reserved index is being filled.
        const other = m.function(type, [], new Body().i32const(42));
        if (layout)
        {
            m.finishLayout(source, out);
        }
        m.function(type, [], layout ? out : source, { at: first, exportAs: 'first' });
        const saved = m.bodyOf(first).slice();
        for (let i = 0; i < 12; i++)
        {
            const draft = m.draft(64).call(other);
            const body = layout ? m.layout(draft) : new Body();
            const count = next(2) ? next(64) : 150000 + next(1000);
            for (let j = 0; j < count; j++)
            {
                body.look().nop();
            }
            if (layout)
            {
                m.finishLayout(draft, body);
            }
            else
            {
                body.call(other);
            }
            m.function(type, [], body);
            assert.deepEqual(m.bodyOf(first), saved);
        }
        return m.toBytes();
    };
    const bytes = build(true);
    assert.deepEqual(bytes, build(false));
    const { first } = /** @type {any} */ (new WebAssembly.Instance(
        new WebAssembly.Module(bytes)).exports);
    assert.equal(first(), 17);
});

test('section sizes include nested UTF-8 lengths and leave the record header free', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [], results: [ValType.i32] });
    const first = m.reserveFunction(type);
    const last = m.function(type, [], new Body().i32const(19));
    const label = 'r'.repeat(126) + '\u{10437}';
    m.nameFunction(last, 'last').nameFunction(first, label);
    m.function(type, [], new Body().i32const(42), { at: first, exportAs: label });
    const bytes = m.toBytes(129);
    assert.equal(bytes.byteOffset, 129);
    assert.equal(bytes.byteLength + 129, bytes.buffer.byteLength);
    new Uint8Array(bytes.buffer, 0, 129).fill(0xff);
    const module = new WebAssembly.Module(bytes);
    const [names] = WebAssembly.Module.customSections(module, 'name');
    const text = [...new TextEncoder().encode(label)];
    const map = [2, first, ...leb128u(text.length), ...text, last, 4, 108, 97, 115, 116];
    assert.deepEqual([...new Uint8Array(names)], [1, ...leb128u(map.length), ...map]);
    const exported = /** @type {any} */ (new WebAssembly.Instance(module).exports);
    assert.equal(exported[label](), 42);
});

test('drafts track the same local bits with dirty scratch and owned storage', ()=>{
    const next = seeded(0x5ca7);
    for (let trial = 0; trial < 64; trial++)
    {
        const m = new ModuleBuilder();
        const owned = m.draft(64);
        const borrowed = m.draft(64, words=>new Int32Array(words).fill(-1));
        const used = new Set(), written = new Set();
        for (let k = 0; k < 100; k++)
        {
            const local = k < 4 ? [15, 16, 63, 64][k] : next(320);
            const write = next(2);
            used.add(local);
            if (write)
            {
                written.add(local);
            }
            for (const body of [owned, borrowed])
            {
                if (write)
                {
                    body.i32const(k).localSet(local);
                }
                else
                {
                    body.localGet(local).drop();
                }
            }
        }
        for (const body of [owned, borrowed])
        {
            for (let i = 0; i < 350; i++)
            {
                assert.equal(body.uses(i), used.has(i));
                assert.equal(body.writes(i), written.has(i));
            }
        }
        assert.deepEqual(borrowed.toBytes(), owned.toBytes());
        owned.release();
        borrowed.release();
    }
});

test('a large batch after another makes no buffer: its chunks take none from its layouts', ()=>{
    trimBodyBuffers();
    const batch = ()=>{
        const m = new ModuleBuilder(length=>new Uint8Array(new ArrayBuffer(length)));
        const type = m.type({ params: [], results: [] });
        for (let r = 0; r < 60; r++)
        {
            const b = m.draft(64);
            while (b.length < 30_000)
            {
                b.look().i32const(b.length).drop();
            }
            const out = m.layout(b);
            m.finishLayout(b, out);
            m.function(type, [], out);
        }
        return m.toBytes();
    };
    const first = batch();
    const { result, made } = allocations(batch);
    assert.deepEqual(result, first);
    assert.ok(first.length > 12 * 128 * 1024, 'more chunks than are kept spare');
    // `globalBytes`, the builder's own.
    assert.deepEqual(made.sizes, [8192]);
    trimBodyBuffers();
});

test('a body taken again is as one just made, whatever it held', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [ValType.i32], results: [] });
    for (let turn = 0; turn < 3; turn++)
    {
        const draft = m.draft(64);
        const { buffer, limit, ...held } = draft;
        const { buffer: other, limit: most, ...fresh } = new Body(64);
        assert.ok(limit > most && buffer.length > other.length, 'the largest room there is');
        assert.deepEqual(held, fresh, `draft ${turn}`);
        draft.unlikely().localGet(0).if().call(0).end().localGet(0).localSet(0);
        Object.assign(draft, { written: {}, exposed: {}, must: {}, mustDepth: 1, space: {},
            frames: {}, memory64: {}, range: 3, bases: {}, ranged: true });
        Object.assign(draft, { written: null, exposed: null, must: null, ranged: false });
        const out = m.layout(draft);
        m.finishLayout(draft, out);
        m.function(type, [ValType.i64], out);
    }
});

test('a builder given back makes the module a new one does, whatever it built before', ()=>{
    /** @param {ModuleBuilder} m @param {number} seed */
    const built = (m, seed)=>{
        const next = seeded(seed);
        const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
        next(2) && m.importFunction('env', 'f', type);
        next(2) && m.importTable('env', 'table', 4);
        for (let k = next(4); k > 0; k--)
        {
            m.exportGlobal(`g${k}`, m.global(ValType.i64, true, BigInt(next(1 << 30))));
        }
        for (let k = next(6); k > 0; k--)
        {
            const index = m.function(type, [ValType.i64], new Body().localGet(0).unlikely()
                .if(EMPTY).nop().end().i32const(next(1 << 20)).op(0x6a), { exportAs: `f${k}` });
            next(2) ? m.nameRegion(index, next(1 << 30), next(2) === 0)
                : m.nameFunction(index, `n${k}`);
            next(3) || m.element(k, [index]);
        }
        const bytes = [...m.toBytes(next(2) * 128)];
        m.done();
        return bytes;
    };
    assert.throws(()=>new ModuleBuilder().done(), /before it was encoded/);
    let again = 0;
    let last = null;
    for (let seed = 1; seed <= 200; seed++)
    {
        const m = moduleBuilder();
        again += m === last ? 1 : 0;
        last = m;
        const bytes = built(m, seed);
        assert.deepEqual(bytes, built(new ModuleBuilder(), seed), `seed ${seed}`);
    }
    assert.ok(again > 50, `one was taken again ${again} times`);
});

test('a region\'s function is named by its address as by the same text', ()=>{
    const module = (/** @type {(m: ModuleBuilder, index: number) => void} */ name)=>{
        const m = new ModuleBuilder();
        const type = m.type({ params: [], results: [] });
        const index = m.function(type, [], new Body());
        m.function(type, [], new Body());
        name(m, index);
        return [...m.toBytes()];
    };
    for (const [address, text] of /** @type {[number, string][]} */ ([[0, 'r00000000'],
        [0x401abc, 'r00401abc'], [0xfffffff9, 'rfffffff9']]))
    {
        assert.deepEqual(module((m, index)=>m.nameRegion(index, address, false)),
            module((m, index)=>m.nameFunction(index, text)));
        assert.deepEqual(module((m, index)=>m.nameRegion(index + 1, address, true)),
            module((m, index)=>m.nameFunction(index + 1, `${text}-copies`)));
    }
});

test('a body written past the room it looked for is refused, not cut short', ()=>{
    const long = (/** @type {Body} */ b)=>{
        // More than any buffer it may have been given holds.
        for (let i = 0; i < 40_000; i++)
        {
            b.nop();
        }
        return b;
    };
    const past = /bytes written from one look for room to the next/;
    assert.throws(()=>long(new Body()).look(), past);
    assert.throws(()=>long(new Body()).toBytes(), past);
    const m = new ModuleBuilder();
    assert.throws(()=>m.function(m.type({ params: [], results: [] }), [], long(new Body())), past);
});
