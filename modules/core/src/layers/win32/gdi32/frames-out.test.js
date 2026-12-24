/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A DIB section's bits in a memory short of pages: its frames go to the page file between two
 * draws and their pages to another block. What is drawn lands in the section's bits all the
 * same, and nowhere else.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, openFrames, openMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import { createScreen } from '../../graphics/gdi/screen.js';
import { surfaceForDibSection } from '../../graphics/gdi/surface.js';
import { testAccount } from '../../cpu/testing.fixture.js';
import { painted, pens } from './fixtures.test.js';

const RAM = 64 << 20;
const FRAME = 0x10000;
const BLACKNESS = 0x42;
const PATCOPY = 0xf00021;
const SRCCOPY = 0xcc0020;

/** A page file in a map. */
const pageFile = ()=>{
    /** @type {Map<string, Uint8Array>} */
    const out = new Map();
    return {
        evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            out.set(name, view.slice());
            return true;
        },
        restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            view.set(/** @type {Uint8Array} */ (out.get(name)));
            return true;
        },
        drop: (/** @type {string} */ name)=>out.delete(name),
    };
};

/**
 * gdi32 over a process whose RAM is `RAM`, a section's bits each a frame of their own;
 * `putOut` sends a frame to the page file and its page to a block filled with 0xee, and
 * `foreign` counts that block's bytes that are not that any more.
 */
const short = async()=>{
    const run = await createMemory({ memory: { hot: RAM, limit: 3 * RAM } });
    const file = pageFile();
    const h = createCorkHost({ memoryBudget: testAccount(), run, engine, space: 2 ** 31,
        memorySize: RAM, trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000,
        pageFile: file, cork: { sliceMs: Infinity, hashSlots: 1 << 16 } });
    let next = 0x40000000;
    let other = 0x50000000;
    /** @type {[number, number][]} */
    const taken = [];
    const window = (/** @type {number} */ address, /** @type {number} */ length)=>
        h.readPhysical(address, length);
    /** What happens as a section's surface is made. @type {(bits: number) => void} */
    let making = ()=>{};
    /** @type {string[]} */
    const lost = [];
    /** Whether a section's surface may stand, asked at each look. @type {(bits: number) => boolean} */
    let looking = ()=>true;
    /** What happens once one was found to stand, before it is drawn on. */
    let looked = ()=>{};
    const machine = painted(128, 128, { divergence: (api, detail, kind)=>{
        lost.push(`${api} ${kind}: ${detail}`);
    }, bits: { window,
        allocate: ()=>{
            const at = next;
            next += 2 * FRAME;
            assert.equal(h.back(at, at + FRAME), true);
            return at;
        },
        // As the graphics layer makes it (`surfaceFor`).
        surfaceFor: bitmap=>{
            making(bitmap.bits);
            if (bitmap.bitCount !== 32)
            {
                // A mask, every bit set.
                return surfaceForDibSection(bitmap, new Uint8Array(FRAME).fill(255), bitmap.bits);
            }
            const bytes = window(bitmap.bits, FRAME);
            return Object.assign(surfaceForDibSection(bitmap, bytes, bitmap.bits) ?? {},
                { stands: ()=>{
                    const stands = looking(bitmap.bits) && h.viewStands(bytes, bitmap.bits);
                    stands && looked();
                    return stands;
                } });
        } } });
    return { h, run, machine, lost, file,
        onLooked: (/** @type {() => void} */ what)=>{
            looked = what;
        },
        onSurface: (/** @type {(bits: number) => void} */ what)=>{
            making = what;
        },
        onLook: (/** @type {(bits: number) => boolean} */ what)=>{
            looking = what;
        },
        /** @param {number} at */
        putOut(at){
            // As where this thread waits for room, its section left meanwhile.
            h.outsideFrames(()=>{
                assert.equal(h.frames().evictNow(at, FRAME), 1);
                h.frames().settle();
                const bytes = (run.pages.free() - 4) * FRAME;
                assert.equal(h.back(other, other + bytes), true);
                h.fillData(other, 0xee, bytes);
                taken.push([other, bytes]);
                other += bytes;
            });
        },
        foreign: ()=>taken.reduce((sum, [at, bytes])=>h.foldPhysical(at, bytes,
            (/** @type {number} */ n, /** @type {number} */ _, /** @type {Uint8Array} */ piece)=>
                n + piece.reduce((m, byte)=>m + Number(byte !== 0xee), 0), sum), 0),
        /** @param {number} at */
        first: at=>[...h.readPhysical(at, FRAME, true).subarray(0, 3)] };
};

test('a section whose frame went out between two draws is drawn on where its bits are now, and'
    + ' the block its page went to is left alone', async()=>{
    const { machine, putOut, foreign, first } = await short();
    const { fns, dc, at } = machine;
    pens(machine, 0, 0x332211);
    fns.PatBlt.handler([dc, 0, 0, 128, 128, BLACKNESS]);
    putOut(at);
    assert.equal(fns.PatBlt.handler([dc, 0, 0, 128, 128, PATCOPY]), 1);
    assert.equal(foreign(), 0);
    assert.deepEqual(first(at), [0x33, 0x22, 0x11]);
    // What was drawn goes out with it and comes back.
    putOut(at);
    assert.deepEqual(first(at), [0x33, 0x22, 0x11]);
    assert.equal(foreign(), 0);
});

test('a blit from a section reads its pixels where they are now, and one whose target goes out'
    + ' as its source comes back is drawn on the target', async()=>{
    const { machine, putOut, foreign, first, onSurface } = await short();
    const { fns, dc, at, section } = machine;
    const from = section(128, 128);
    pens(machine, 0, 0x332211);
    fns.PatBlt.handler([dc, 0, 0, 128, 128, BLACKNESS]);
    fns.SelectObject.handler([from.dc, fns.CreateSolidBrush.handler([0x665544])]);
    fns.PatBlt.handler([from.dc, 0, 0, 128, 128, PATCOPY]);
    putOut(from.at);
    let once = true;
    onSurface(bits=>{
        if (bits === from.at && once)
        {
            once = false;
            putOut(at);
        }
    });
    assert.equal(fns.BitBlt.handler([dc, 0, 0, 128, 128, from.dc, 0, 0, SRCCOPY]), 1);
    assert.equal(once, false, 'the target went out between the two');
    assert.equal(foreign(), 0);
    assert.deepEqual([first(at), first(from.at)], [[0x66, 0x55, 0x44], [0x66, 0x55, 0x44]]);
});

test('one the memory never holds both sides of is not drawn, and said as a loss', async()=>{
    const { machine, lost, onLook } = await short();
    const { fns, dc, at, section } = machine;
    const from = section(128, 128);
    // The target gone at every look, as the source takes its page again and again.
    let looks = 0;
    onLook(bits=>bits !== at || ++looks < 0);
    assert.equal(fns.BitBlt.handler([dc, 0, 0, 128, 128, from.dc, 0, 0, SRCCOPY]), 0);
    assert.ok(looks > 1 && looks < 40, `${looks} looks`);
    assert.equal(lost.length, 1);
    assert.match(lost[0], /^BitBlt loss: the memory cannot hold/);
    onLook(()=>true);
    assert.equal(fns.BitBlt.handler([dc, 0, 0, 128, 128, from.dc, 0, 0, SRCCOPY]), 1);
    assert.equal(lost.length, 1);
});

for (const name of ['MaskBlt', 'PlgBlt'])
{
    test(`${name} by a mask, its target gone out as the mask is taken, is drawn on the target`,
        async()=>{
            const { machine, putOut, foreign, first, onSurface } = await short();
            const { fns, dc, at, section, view } = machine;
            const from = section(128, 128);
            fns.SelectObject.handler([from.dc, fns.CreateSolidBrush.handler([0x665544])]);
            fns.PatBlt.handler([from.dc, 0, 0, 128, 128, PATCOPY]);
            fns.PatBlt.handler([dc, 0, 0, 128, 128, BLACKNESS]);
            const mask = section(128, 128, { bitCount: 1 });
            let once = true;
            onSurface(bits=>{
                if (bits === mask.at && once)
                {
                    once = false;
                    putOut(at);
                }
            });
            // The three corners PlgBlt draws the source's to.
            const corners = 0x200;
            [0, 0, 128, 0, 0, 128].forEach((value, k)=>view.setInt32(corners + k * 4, value, true));
            assert.equal(name === 'MaskBlt'
                // Where the mask is 0 the background's operation: the source's too.
                ? fns.MaskBlt.handler([dc, 0, 0, 128, 128, from.dc, 0, 0, mask.bitmap, 0, 0,
                    (SRCCOPY & 0xffffff) * 256 + SRCCOPY])
                : fns.PlgBlt.handler([dc, corners, from.dc, 0, 0, 128, 128, mask.bitmap, 0, 0]), 1);
            assert.equal(once, false, 'the target went out as the mask was taken');
            assert.equal(foreign(), 0);
            assert.deepEqual(first(at), [0x66, 0x55, 0x44]);
        });
}

test('the screen\'s surfaces, and a window\'s context on one, are taken again once their pages'
    + ' moved', async()=>{
    const { h, putOut, foreign, first } = await short();
    let next = 0x48000000;
    const whole = { left: 0, top: 0, right: 128, bottom: 128 };
    /** Whether two never lie in the memory at once, and the rows written then. */
    let never = false;
    let written = 0;
    const screen = createScreen({
        allocate: ()=>{
            const at = next;
            next += 2 * FRAME;
            assert.equal(h.back(at, at + FRAME), true);
            return at;
        },
        memory: /** @type {any} */ ({
            contiguous: (/** @type {number} */ address, /** @type {number} */ length)=>
                h.contiguousPhysical(address, length),
            windowStands: (/** @type {Uint8Array} */ bytes, /** @type {number} */ address)=>
                !never && h.viewStands(bytes, address),
            readInto: (/** @type {number} */ at, /** @type {number} */ length,
                /** @type {Uint8Array} */ into, from = 0)=>h.readInto(at, length, into, from),
            writeFrom: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes,
                /** @type {number} */ from, /** @type {number} */ length)=>
            {
                written++;
                h.writePhysical(at, bytes.subarray(from, from + length));
            },
        }),
        size: ()=>({ width: 128, height: 128 }),
        surfaceOf: hwnd=>({ hwnd, rect: whole }),
        windows: ()=>[{ hwnd: 1, rect: whole, shown: true, shape: [whole] }],
    });
    const view = /** @type {any} */ (screen.surfaceFor({ window: 1 }));
    const held = /** @type {any} */ (screen.windowSurface(1,
        { left: 0, top: 0, right: 128, bottom: 128 }));
    assert.equal(view.stands(), true);
    const laid = h.layoutEpoch();
    assert.equal(h.layoutEpoch(), laid);
    putOut(held.buffer);
    assert.notEqual(h.layoutEpoch(), laid, 'a frame that moves is told');
    assert.equal(view.stands(), false);
    /** @type {any} */ (screen.windowSurface(1, { left: 0, top: 0, right: 128, bottom: 128 }))
        .surface.write(0, 0, 0x112233);
    assert.equal(foreign(), 0);
    assert.deepEqual(first(held.buffer), [0x33, 0x22, 0x11]);

    // Composed of a window and onto a screen that are both out: one read back may send the other
    // there again.
    const shown = /** @type {any} */ (screen.compose());
    assert.deepEqual(first(shown.buffer), [0x33, 0x22, 0x11]);
    for (let turn = 0; turn < 6; turn++)
    {
        never = false;
        /** @type {any} */ (screen.windowSurface(1, whole)).surface.write(0, 0, 0x010101 * turn);
        never = turn >= 4;
        putOut(shown.buffer);
        putOut(held.buffer);
        screen.invalidate();
        const composed = /** @type {any} */ (screen.compose()).surface;
        assert.equal(composed.stands(), !never);
        assert.equal(composed.read(0, 0), 0x010101 * turn);
        assert.equal(foreign(), 0, `turn ${turn}: nobody else's page was written`);
        assert.deepEqual(first(shown.buffer), [turn, turn, turn]);
    }
    assert.equal(written, 2 * 128, 'by rows, where they never lie there at once');
});

test('a draw from the host\'s own event loop holds its pixels where they lie till the turn ends:'
    + ' another thread that wants the page waits', async()=>{
    const { run, machine, file, foreign, first, onLooked } = await short();
    const { fns, dc, at } = machine;
    pens(machine, 0, 0x332211);
    fns.PatBlt.handler([dc, 0, 0, 128, 128, BLACKNESS]);
    // Another thread of the process: its own identity, its own opening of the space.
    const theirs = openMemory(run.memory);
    const their = openFrames({ pages: theirs.pages, space: 0, pageFile: file });
    let page = -1;
    let once = true;
    onLooked(()=>{
        if (once)
        {
            once = false;
            assert.equal(their.evictNow(at, FRAME), 1);
            their.settle();
            page = their.figures().evicting;
        }
    });
    assert.equal(fns.PatBlt.handler([dc, 0, 0, 128, 128, PATCOPY]), 1);
    assert.equal(once, false);
    assert.equal(page, 1, 'on its way out, and not gone under the draw');
    await new Promise(resolve=>setImmediate(resolve));
    their.settle();
    assert.equal(their.figures().evicting, 0, 'gone once the turn ended');
    assert.deepEqual(first(at), [0x33, 0x22, 0x11]);
    assert.equal(foreign(), 0);
    their.close();
    theirs.close();
});

test('a view lent for writing stays where it lies as frames are asked for', async()=>{
    const { run, h, machine, file } = await short();
    const { fns, dc, at } = machine;
    fns.PatBlt.handler([dc, 0, 0, 128, 128, BLACKNESS]);
    const theirs = openMemory(run.memory);
    const their = openFrames({ pages: theirs.pages, space: 0, pageFile: file });
    assert.equal(h.viewStands(h.readPhysical(at, 16), at), true);
    const loan = h.writablePhysical(at, 16);
    assert.ok(loan);
    assert.equal(their.evictNow(at, FRAME), 1);
    // Its own frame, there already: the asking alone is what may leave the section.
    h.takeFrames(at + FRAME, FRAME, run.pages);
    their.settle();
    assert.equal(their.figures().evicting, 1, 'not gone from under the writer');
    loan.close();
    await new Promise(resolve=>setImmediate(resolve));
    their.settle();
    assert.equal(their.figures().evicting, 0);
    their.close();
    theirs.close();
});
