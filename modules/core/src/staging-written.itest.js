/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whole Direct3D 11 programs that fill a STAGING texture and copy out of it, its bytes read by
 * the graphics thread where the program writes them (`d3d10/render.js`, `lent`): what is written
 * after a copy never reaches the picture that copy made, and a map that does not wait is let on.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';
import { ID3D11DEVICECONTEXT_SLOTS, ID3D11DEVICE_SLOTS } from './layers/graphics/seam/d3d11.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';

const [WIDTH, HEIGHT, ROUNDS] = [1024, 1024, 3];
const [RGBA8, DEFAULT, STAGING, RESOURCE, CPU_WRITE] = [28, 0, 3, 8, 0x10000];
const [WRITE, DO_NOT_WAIT] = [2, 0x100000];
/** Where a round's mark is written: the last bytes, which a copy reads last. */
const MARK_AT = WIDTH * HEIGHT * 4 - 32;
/** @param {number} copy */
const markOf = copy=>0x5a000000 + copy * 0x01010101;
/** @param {number} count */
const marksOf = count=>Array.from({ length: count }, (_, copy)=>new Uint8Array(
    new Uint32Array(8).fill(markOf(copy)).buffer));
/** @param {number[]} words */
const dwords = (...words)=>words.flatMap(u32);
/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Argument} Argument */

/**
 * A program with a device, 4 MB of its own (`bytes`) that `initial` names, and `body`, which ends
 * it: a refused call's number is its exit code.
 *
 * @param {32 | 64} bits
 * @param {(p: { w: any, checked: () => void, context: (name: string, ...args: Argument[]) => void,
 *     texture: (desc: string, initial: Argument, out: string) => void,
 *     mark: (name: string, copy: number) => void }) => void} body
 */
const program = (bits, body)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'],
        'D3D11.dll': ['D3D11CreateDevice'] },
    data: {
        ...Object.fromEntries(['device', 'context', 'staging', 'target', 'bytes']
            .map(name=>[name, bits / 8])),
        stagingDesc: dwords(WIDTH, HEIGHT, 1, 1, RGBA8, 1, 0, STAGING, 0, CPU_WRITE, 0),
        targetDesc: dwords(WIDTH, HEIGHT, 1, 1, RGBA8, 1, 0, DEFAULT, RESOURCE, 0, 0),
        initial: bits / 8 + 8, mapped: bits / 8 + 8, told: 4, none: 4,
    },
}, w=>{
    let step = 0;
    const checked = ()=>{
        w.test();
        w.jump('jz', `ok${++step}`);
        w.call('ExitProcess', [step]);
        w.label(`ok${step}`);
    };
    w.call('D3D11CreateDevice', [0, 1, 0, 0, 0, 0, 7, at('device'), 0, at('context')]);
    checked();
    w.call('VirtualAlloc', [0, WIDTH * HEIGHT * 4, 0x3000, 4]);
    w.keep('bytes');
    w.keep('initial');
    w.store('initial', bits / 8, WIDTH * 4);
    body({ w, checked,
        context: (name, ...args)=>w.method('context', slotIn(ID3D11DEVICECONTEXT_SLOTS, name),
            args),
        texture: (desc, initial, out)=>{
            w.method('device', slotIn(ID3D11DEVICE_SLOTS, 'CreateTexture2D'), [at(desc), initial,
                at(out)]);
            checked();
        },
        mark: (name, copy)=>{
            for (let word = 0; word < 8; word++)
            {
                w.storeThrough(name, MARK_AT + word * 4, markOf(copy));
            }
        } });
});

/**
 * Work of the GPU's, whose submit the fixture looks through: what is only written to the queue
 * has none.
 *
 * @param {{ context: (name: string, ...args: Argument[]) => void,
 *     texture: (desc: string, initial: Argument, out: string) => void }} p
 */
const submitted = ({ context, texture })=>{
    texture('targetDesc', 0, 'mapped');
    context('CopyResource', held('mapped'), held('target'));
    context('Flush');
};

/**
 * `ROUNDS` STAGING textures made with first bytes and let go of, two pictures copied out of each:
 * written, copied, and at once written again and copied again, by a map that waits or, `polls`,
 * one asked again until it need not. Its exit code is a refused call's number; 99, never told
 * to wait.
 *
 * @param {32 | 64} bits @param {boolean} polls
 */
const copies = (bits, polls)=>program(bits, ({ w, checked, context, texture, mark })=>{
    for (let copy = 0; copy < 2 * ROUNDS; copy++)
    {
        if (copy % 2 === 0)
        {
            texture('stagingDesc', at('initial'), 'staging');
        }
        const again = `again${copy}`;
        const open = `open${copy}`;
        w.label(again);
        context('Map', held('staging'), 0, WRITE, polls ? DO_NOT_WAIT : 0, at('mapped'));
        if (polls)
        {
            w.test();
            w.jump('jz', open);
            w.add('told', 1);
            w.jump('jmp', again);
            w.label(open);
        }
        else
        {
            checked();
        }
        mark('mapped', copy);
        context('Unmap', held('staging'), 0);
        texture('targetDesc', 0, 'target');
        context('CopyResource', held('target'), held('staging'));
        if (copy % 2 === 1)
        {
            w.method('staging', 2);
        }
    }
    submitted({ context, texture });
    if (polls)
    {
        w.compareWords('told', 'none');
        w.jump('jnz', 'waited');
        w.call('ExitProcess', [99]);
        w.label('waited');
    }
    w.call('ExitProcess', [0]);
});

/**
 * What a call is handed, written over as soon as it returns: a texture's first bytes, an update's
 * and a STAGING texture's, copied out of it after.
 *
 * @param {32 | 64} bits
 */
const handed = bits=>program(bits, ({ w, context, texture, mark })=>{
    mark('bytes', 0);
    texture('targetDesc', at('initial'), 'target');
    mark('bytes', 1);
    context('UpdateSubresource', held('target'), 0, 0, held('bytes'), WIDTH * 4, 0);
    mark('bytes', 2);
    texture('stagingDesc', at('initial'), 'staging');
    mark('bytes', 3);
    context('CopyResource', held('target'), held('staging'));
    submitted({ context, texture });
    w.call('ExitProcess', [0]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const polls of [false, true])
    {
        test(`${bits} bits: each picture copied out of a STAGING texture is what it held at the`
            + ` copy, ${polls ? 'mapped until it need not wait' : 'written again at once'}`,
        { timeout: 120_000 }, async()=>{
            const marks = marksOf(2 * ROUNDS);
            const { code, divergences, seen, text } = await runInGraphicsThread(
                copies(bits, polls), marks, 0, { memorySize: 256 << 20, cpu: { cores: 1 } });
            assert.equal(code, 0, text);
            assert.deepEqual(divergences, []);
            assert.deepEqual(seen, marks.map(()=>true));
        });
    }
    test(`${bits} bits: bytes a call is handed are what they were at the call, though written over`
        + ' as it returns', { timeout: 120_000 }, async()=>{
        const [never, ...marks] = marksOf(4).reverse();
        const { code, divergences, seen, given, text } = await runInGraphicsThread(handed(bits),
            marks, 0, { memorySize: 256 << 20, cpu: { cores: 1 } }, [never]);
        assert.equal(code, 0, text);
        assert.deepEqual(divergences, []);
        assert.deepEqual([seen, given], [[true, true, true], [false]]);
    });
}
