/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of code another executor writes while this one forms it: a process writes its next
 * program over the last, and nothing tells this executor. The write is made at every k-th byte
 * read, over each shape of region at both widths. A region is of one text, however torn, the
 * copy kept of it the text it was formed from (`observedBytes`); and the runtime runs none of
 * a text that is no longer there, and has the new one in the end.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODE_64 } from '../decode/decoder.js';
import { formRegion, formShared } from '../region.js';
import { formedWith } from '../region-told.js';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { observedBytes } from './live-bytes.js';
import { createCorkRuntime } from './cork-runtime.js';
import { sharedCodeBytes } from './shared-code.js';

const CODE = 0x2000, CALLEE = 0x2100, TABLE = 0x3000, CASES = 0x2200, STACK = 0x80000;
const le = (/** @type {number} */ value, bytes = 4)=>Array.from({ length: bytes },
    (_, i)=>(i < 4 ? value >>> 8 * i & 0xff : 0));

/**
 * One of two texts of a region's shape, by address; its answer is left in edx.
 * @type {Record<string, (bits: 32 | 64, text: 0 | 1) => { code: [number, number[]][],
 *     targets?: [number, number[]][] }>}
 */
const SHAPES = {
    // mov ecx, n; L: add edx, i (or: xor edx, ecx); dec ecx; jnz L; hlt
    'a loop': (_, text)=>({ code: [[CODE, [0xb9, ...le(90 + text), ...text === 0
        ? [0x83, 0xc2, 0x03] : [0x31, 0xca, 0x90], 0xff, 0xc9, 0x75, 0xf9, 0xf4]]] }),
    // mov ecx, n; L: call F; dec ecx; jnz L; hlt; F: add edx, i; (inc edx;) ret
    'a callee formed in': (_, text)=>({ code: [
        [CODE, [0xb9, ...le(70 + 9 * text), 0xe8, ...le(CALLEE - CODE - 10), 0xff, 0xc9, 0x75,
            0xf7, 0xf4]],
        [CALLEE, [0x83, 0xc2, 0x05 + text, ...text === 0 ? [0x90, 0x90] : [0xff, 0xc2], 0xc3]]] }),
    // mov ecx, 80; L: mov eax, ecx; and eax, 3; jmp [TABLE + eax * width]; the cases:
    // add edx, i; dec ecx; jnz L; hlt
    'a switch': (bits, text)=>{
        const width = bits / 8;
        const at = (/** @type {number} */ i)=>CASES + i * 0x20;
        return { code: [
            [CODE, [0xb9, ...le(80), 0x89, 0xc8, 0x83, 0xe0, 0x03, 0xff, 0x24,
                bits === 64 ? 0xc5 : 0x85, ...le(TABLE)]],
            [TABLE, [0, 1, 2, 3].flatMap(i=>le(at(text === 0 ? i : 3 - i), width))],
            ...[0, 1, 2, 3].map(i=>/** @type {[number, number[]]} */ ([at(i),
                [0x83, 0xc2, 1 + i * (2 + text), 0xff, 0xc9, 0x0f, 0x85,
                    ...le(CODE + 5 - (at(i) + 11)), 0xf4]]))] };
    },
    // mov ecx, 60; mov eax, CALLEE; L: call eax; dec ecx; jnz L; hlt
    'a predicted call': (_, text)=>({ code: [
        [CODE, [0xb9, ...le(60), 0xb8, ...le(CALLEE), 0xff, 0xd0, 0xff, 0xc9, 0x75, 0xfa, 0xf4]],
        // add edx, 7; add edx, 0; ret (or: inc edx three times; ret - blocks of the same bytes,
        // their instructions of other lengths: a tear their hash does not show)
        [CALLEE, text === 0 ? [0x83, 0xc2, 0x07, 0x83, 0xc2, 0x00, 0xc3]
            : [0xff, 0xc2, 0xff, 0xc2, 0xff, 0xc2, 0xc3]]],
    targets: [[CODE + 10, [CALLEE]]] }),
};
const WIDTHS = /** @type {const} */ ([32, 64]);

/** A region as its emitter takes it. @param {import('../region.js').Region} region */
const contentOf = ({ hash, blocks, tables })=>({ hash, tables, blocks: blocks.map(
    ({ start, end, instructions, exit })=>({ start, end, instructions, exit })) });

for (const bits of WIDTHS)
{
    for (const [shape, textOf] of Object.entries(SHAPES))
    {
        test(`${bits} bits, ${shape}: written at any byte read, it is formed of the text it keeps`,
            ()=>{
                const [before, after] = /** @type {const} */ ([0, 1]).map(text=>textOf(bits, text));
                const form = { ...bits === 64 ? { mode: MODE_64 } : {},
                    ...formedWith({ targets: before.targets }) };
                /** How many regions were not what forming their own copy gives.
                 * @param {(read: (at: number) => number) => (at: number) => number} over */
                const tornBy = over=>{
                    let torn = 0;
                    for (let k = 1, done = false; !done; k++)
                    {
                        const bytes = new Map(before.code.flatMap(([at, code])=>code.map(
                            (byte, i)=>/** @type {[number, number]} */ ([at + i, byte]))));
                        let reads = 0;
                        const region = formRegion(over(at=>{
                            if (++reads === k)
                            {
                                after.code.forEach(([to, code])=>code.forEach((byte, i)=>
                                    bytes.set(to + i, byte)));
                            }
                            return bytes.get(at) ?? 0xf4;
                        }), CODE, { ...form, shared: formShared() });
                        done = reads < k;
                        const kept = new Map(region.sources?.flatMap(({ start, bytes: copy })=>
                            Array.from(copy, (byte, i)=>/** @type {[number, number]} */ (
                                [start + i, byte]))));
                        const again = formRegion(at=>kept.get(at) ?? 0xf4, CODE, form);
                        torn += Number(JSON.stringify(contentOf(region))
                            !== JSON.stringify(contentOf(again)));
                    }
                    return torn;
                };
                assert.equal(tornBy(read=>observedBytes(read).stable), 0);
                // Read as it lies, some are torn: the write is made where it matters.
                assert.ok(tornBy(read=>read) > 0);
            });
    }
}

/** A runtime of one of two executors over a memory of its own.
 * @param {32 | 64} bits @param {(count: number) => void} onRead @param {object} [config] */
function machine(bits, onRead, config = {}){
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16, bits });
    const shared = pagesFor(layout, tablesSize(layout)) * 65536;
    const pages = Math.ceil((shared + sharedCodeBytes(2)) / 65536);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const ram = new Uint8Array(memory.buffer, layout.ramBase);
    const view = new DataView(memory.buffer);
    view.setUint8(layout.x87Empty, 0xff);
    let reads = 0;
    const runtime = createCorkRuntime({ memory, layout, imports: { trap: ()=>0, rdtsc: ()=>0 },
        config: { sharedCode: { at: shared, index: 0 }, ...config },
        read: address=>{
            onRead(++reads);
            return ram[address] ?? 0;
        } });
    const reg = (/** @type {number} */ index)=>layout.regs + index * bits / 8;
    return { runtime, reads: ()=>reads,
        /** @param {[number, number[]][]} code */
        write: code=>code.forEach(([at, bytes])=>ram.set(bytes, at)),
        run(){
            view.setUint32(reg(2), 0, true);
            view.setUint32(reg(4), STACK, true);
            const { kind } = runtime.run(runtime.entryOf(CODE), 1e6);
            return `${kind} ${view.getUint32(reg(2), true)}`;
        } };
}

/** Asked for as a host asks for hot code: once. @param {ReturnType<typeof machine>} m */
async function translated(m){
    m.runtime.noteHot(CODE, 0, 64);
    for (let turn = 0; turn < 8 && m.runtime.entryOf(CODE) < 0; turn++)
    {
        await m.runtime.translatePending();
    }
    return m.runtime.entryOf(CODE) >= 0;
}

for (const bits of WIDTHS)
{
    for (const [shape, textOf] of Object.entries(SHAPES))
    {
        // A runtime predicts what it sampled, and forms it as it forms the others.
        textOf(bits, 0).targets === undefined && test(`${bits} bits, ${shape}: written at any`
            + ' byte read, what runs is the text that is there',
        async()=>{
            const { code: before } = textOf(bits, 0);
            const { code: after } = textOf(bits, 1);
            const answers = [];
            for (const code of [before, after])
            {
                const m = machine(bits, ()=>{});
                m.write(code);
                assert.ok(await translated(m));
                answers.push(m.run());
            }
            assert.ok(answers.every(answer=>answer.startsWith('halt')) && answers[0]
                    !== answers[1], answers.join(', '));
            for (let k = 1, written = true; written; k++)
            {
                written = false;
                const m = machine(bits, count=>{
                    if (count === k)
                    {
                        m.write(after);
                        written = true;
                    }
                });
                m.write(before);
                assert.ok(await translated(m), `read ${k}: it is translated in the end`);
                assert.equal(m.run(), answers[Number(written)], `read ${k}`);
            }
        });
    }
}

for (const bits of WIDTHS)
{
    test(`${bits} bits, a region formed again for a call it makes: written at any byte read, what`
        + ' runs is the text that is there', async()=>{
        const [before, after] = /** @type {const} */ ([0, 1]).map(text=>
            SHAPES['a predicted call'](bits, text).code);
        // Formed again once its call is sampled, its callee in it; the write is made then.
        let formedAgain = 0;
        for (let k = 1, written = true; written; k++)
        {
            written = false;
            let armed = Infinity;
            const m = machine(bits, count=>{
                if (count === armed + k)
                {
                    m.write(after);
                    written = true;
                }
            }, { callTargets: true, reformWait: 0, predictAfter: 8, predictCalls: 0 });
            m.write(before);
            const reforms = ()=>/** @type {any} */ (m.runtime.diagnostics()).reforms;
            /** @param {() => boolean} done */
            const until = async done=>{
                for (let turn = 0; turn < 200 && !done(); turn++)
                {
                    for (const at of [CODE, CALLEE])
                    {
                        m.runtime.entryOf(at) < 0 && m.runtime.noteHot(at, 0, 64);
                    }
                    await m.runtime.translatePending();
                    m.runtime.entryOf(CODE) >= 0 && m.runtime.entryOf(CALLEE) >= 0 && m.run();
                }
                assert.ok(done(), `read ${k}: never done`);
            };
            await until(()=>m.runtime.entryOf(CODE) >= 0 && m.runtime.entryOf(CALLEE) >= 0);
            const answer = m.run();
            armed = m.reads();
            await until(()=>written || reforms() > 0);
            formedAgain += Number(reforms() > 0);
            // Formed of two texts, it is refused as it is emitted, its address left to the
            // interpreter till a page of it is written.
            const { barren, refused } = /** @type {any} */ (m.runtime.diagnostics());
            assert.deepEqual([barren, Object.keys(refused)], [0, []], `read ${k}`);
            if (written)
            {
                // What the write tells every executor, as this one's next slice hears it.
                after.forEach(([at, code])=>m.runtime.stored(at, code.length));
                await until(()=>m.runtime.entryOf(CODE) >= 0 && m.runtime.entryOf(CALLEE) >= 0);
                assert.notEqual(m.run(), answer, `read ${k}: the old text ran`);
                assert.equal(m.run(), `halt ${60 * 3}`, `read ${k}`);
            }
        }
        assert.ok(formedAgain > 0);
    });
}

test('code written all the while is formed five times in a row, then once each time it is hot'
    + ' again', async()=>{
    const texts = [0, 1].map(text=>SHAPES['a loop'](32, /** @type {0 | 1} */ (text)).code);
    const m = machine(32, count=>{
        count % 7 === 0 && m.write(texts[count % 2]);
    });
    m.write(texts[0]);
    const dropped = async()=>{
        for (let turn = 0; turn < 20; turn++)
        {
            await m.runtime.translatePending();
        }
        assert.ok(m.runtime.entryOf(CODE) < 0);
        return /** @type {any} */ (m.runtime.diagnostics()).dropped;
    };
    m.runtime.noteHot(CODE, 0, 64);
    assert.equal(await dropped(), 5);
    assert.equal(await dropped(), 5, 'left to the interpreter');
    m.runtime.noteHot(CODE, 0, 128);
    assert.equal(await dropped(), 6);
});
