/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The two buffers of a window change places at SwapBuffers, as every pixel format here says
 * (PFD_SWAP_EXCHANGE, `roadmap/decisions.md` A125; Wine's opengl32 test_other_process_window). The
 * second of them is there only for a program that can see it: one that clears first has one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
// reference: the fixture holds the old renderer for other tests, and nothing here draws by it.
const { HDC, VERTICES, begin, side } = await import('./two-sides.fixture.js');

const OUT = 0x3000;
const OTHER = 2;
/** @param {number} value */
const float = value=>new Uint32Array(Float32Array.of(value).buffer)[0];
/** @type {Record<string, number[]>} */
const COLOURS = { red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255], black: [0, 0, 0] };

/** The colour of the picture read last, as the clears and copies before left it. The device of
 * the tests draws nothing. @param {any[]} calls */
function lastRead(calls){
    /** @type {Map<any, string>} */
    const pictures = new Map();
    let read = '';
    const of = (/** @type {any} */ texture)=>pictures.get(texture) ?? 'black';
    for (const call of calls)
    {
        if (call.op === 'beginRenderPass')
        {
            for (const { view, loadOp, clearValue } of call.descriptor.colorAttachments)
            {
                const seen = loadOp === 'clear' && [...Object.values(clearValue)].slice(0, 3)
                    .map((/** @type {number} */ value)=>Math.round(value * 255)).join();
                seen && pictures.set(view.texture, Object.keys(COLOURS).find(name=>
                    COLOURS[name].join() === seen) ?? seen);
            }
        }
        else if (call.op === 'copyTextureToTexture')
        {
            pictures.set(call.destination.texture, of(call.source.texture));
        }
        else if (call.op === 'copyTextureToBuffer')
        {
            read = of(call.source.texture);
        }
    }
    return read;
}

/** @param {import('node:test').TestContext} t */
async function program(t){
    const on = await side(true, { told: true });
    t.after(()=>on.end());
    const { gl } = on;
    await begin(on);
    return { on, gl,
        clear: async(/** @type {string} */ colour)=>{
            await gl('glClearColor', ...COLOURS[colour].map(value=>float(value / 255)), float(1));
            await gl('glClear', GL.COLOR_BUFFER_BIT);
        },
        swap: (hdc = HDC)=>gl('wglSwapBuffers', hdc),
        read: async()=>{
            await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, OUT);
            return lastRead(on.gpu.calls);
        },
        draw: async()=>{
            await gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
            await gl('glEnableClientState', GL.VERTEX_ARRAY);
            await gl('glDrawArrays', GL.TRIANGLES, 0, 3);
        },
        /** The pictures of windows made, by the names a report has them under. */
        made: ()=>on.gpu.calls.filter((/** @type {any} */ call)=>call.op === 'createTexture'
            && /^gl-window/.test(call.descriptor.label))
            .map((/** @type {any} */ call)=>call.descriptor.label),
    };
}

test('what is read after a swap is the picture before the last', async t=>{
    const { on, gl, clear, swap, read } = await program(t);
    await clear('red');
    assert.equal(await read(), 'red');
    await swap();
    assert.equal(await read(), 'black', 'nothing was drawn before the first');
    assert.equal(await read(), 'black');
    await swap();
    assert.equal(await read(), 'red', 'a swap with nothing drawn is one too');
    await clear('green');
    await swap();
    assert.equal(await read(), 'black');
    await clear('blue');
    await swap();
    assert.equal(await read(), 'green');
    assert.equal(await gl('glGetError'), 0);
    assert.deepEqual(on.said, []);
});

test('the front buffer is what was shown last', async t=>{
    const { gl, clear, swap, read } = await program(t);
    await clear('red');
    await swap();
    await gl('glReadBuffer', GL.FRONT);
    assert.equal(await read(), 'red');
    await gl('glReadBuffer', GL.BACK);
    assert.equal(await read(), 'black');
    await clear('green');
    await gl('glReadBuffer', GL.FRONT);
    assert.equal(await read(), 'red');
    await swap();
    assert.equal(await read(), 'green');
});

test('one that clears the window first has one picture, and one that draws over it has two',
    async t=>{
        const { clear, swap, draw, made } = await program(t);
        for (let frame = 0; frame < 4; frame++)
        {
            await clear('red');
            await draw();
            await swap();
        }
        assert.deepEqual(made(), ['gl-window']);
        for (let frame = 0; frame < 4; frame++)
        {
            await draw();
            await swap();
        }
        assert.deepEqual(made(), ['gl-window', 'gl-window-second']);
    });

test('two contexts of one window have the same two pictures, and windows each their own',
    async t=>{
        const { on, gl, clear, swap, read } = await program(t);
        const first = await gl('wglGetCurrentContext');
        const second = await gl('wglCreateContext', HDC);
        await clear('red');
        await swap();
        assert.equal(await read(), 'black');
        await gl('wglMakeCurrent', HDC, second);
        assert.equal(await read(), 'black');
        await clear('green');
        await swap();
        assert.equal(await read(), 'red');
        await gl('wglMakeCurrent', HDC, first);
        assert.equal(await read(), 'red');
        await clear('blue');
        await gl('wglMakeCurrent', HDC, second);
        assert.equal(await read(), 'blue');
        assert.equal(await gl('wglSetPixelFormat', OTHER, 9, 0), 1);
        await gl('wglMakeCurrent', OTHER, second);
        await clear('green');
        await swap(OTHER);
        assert.equal(await read(), 'black');
        await gl('wglMakeCurrent', HDC, first);
        assert.equal(await read(), 'blue');
        assert.deepEqual(on.said, []);
    });
