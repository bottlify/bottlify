/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an OpenGL draw recorded and not submitted yet names is not destroyed before it is:
 * by the other context of a share group, current on a thread of its own, that deletes,
 * respecifies and swaps meanwhile (on one thread a switch of contexts flushes the one that
 * leaves), nor by a flush whose replay ends after later frames were cut.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLACES, floatBits, runOn } from '../gpu-programs.fixture.js';
import { GL } from './constants.js';

const HDC = 0x900d;

for (const where of PLACES)
{
    for (const what of ['texture', 'buffer'])
    {
        for (const how of ['deleted', 'deleted, with no swap after,',
            'deleted by the context that drew, and frames shown', 'written again',
            'given another size'])
        {
            test(`drawn on the ${where}: a ${what} ${how} by another context while a draw of`
                + ' it waits', { timeout: 30_000 }, async t=>{
                const { gpu, held, process, end } = await runOn(t, where);
                const { api, guest, onThread } = await process();
                const table = api.create('opengl', { present: ()=>{} }).table;
                /** @param {string} name @param {number[]} args */
                const gl = (name, ...args)=>table[name].handler(args);
                const at = guest.allocate(0x1000);
                const data = guest.allocate(0x10000);
                const textured = what === 'texture';
                const own = how.includes('that drew');
                onThread(1);
                gl('wglSetPixelFormat', HDC, 1, 0);
                const [drawing, other] = [gl('wglCreateContext', HDC), gl('wglCreateContext', HDC)];
                assert.equal(gl('wglShareLists', drawing, other), 1);
                assert.equal(gl('wglMakeCurrent', HDC, drawing), 1);
                gl(textured ? 'glGenTextures' : 'glGenBuffersARB', 1, at);
                const name = new DataView(guest.whole.buffer).getUint32(at, true);
                const bind = ()=>{
                    if (textured)
                    {
                        gl('glEnable', GL.TEXTURE_2D);
                        gl('glBindTexture', GL.TEXTURE_2D, name);
                    }
                    else
                    {
                        gl('glBindBufferARB', GL.ARRAY_BUFFER, name);
                    }
                };
                /** @param {number} value @param {number} [side] */
                const give = (value, side = 4)=>{
                    guest.whole.fill(value, data, data + side * side * 16);
                    if (textured)
                    {
                        gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
                        gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, side, side, 0, GL.RGBA,
                            GL.UNSIGNED_BYTE, data);
                    }
                    else
                    {
                        gl('glBufferDataARB', GL.ARRAY_BUFFER, side * side * 16, data,
                            GL.STATIC_DRAW);
                    }
                };
                let draws = 0;
                const draw = ()=>{
                    draws++;
                    if (textured)
                    {
                        gl('glBegin', GL.TRIANGLES);
                        [0, 1, 2].forEach(k=>gl('glVertex2f', floatBits(k), floatBits(k & 1)));
                        gl('glEnd');
                        return;
                    }
                    gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
                    gl('glEnableClientState', GL.VERTEX_ARRAY);
                    gl('glDrawArrays', GL.TRIANGLES, 0, 3);
                };
                /** A frame shown, played where the contexts draw. */
                let shows = 0;
                const shown = async(swaps = true)=>{
                    if (swaps)
                    {
                        assert.equal(await gl('wglSwapBuffers', HDC), 1);
                        shows++;
                    }
                    await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
                };
                bind();
                give(1);
                draw();
                await shown();
                gpu.reset();
                draws = shows = 0;
                draw();
                const remove = ()=>gl(textured ? 'glDeleteTextures' : 'glDeleteBuffersARB', 1, at);
                if (own)
                {
                    remove();
                }

                onThread(2);
                assert.equal(gl('wglMakeCurrent', HDC, other), 1);
                if (!own)
                {
                    bind();
                    if (how.startsWith('deleted'))
                    {
                        remove();
                    }
                }
                for (let frame = 0; frame < 4; frame++)
                {
                    if (how.startsWith('deleted'))
                    {
                        gl('glClear', GL.COLOR_BUFFER_BIT);
                        draws++;
                    }
                    else
                    {
                        give(2 + frame, how === 'written again' ? 4 : 8 << frame);
                        draw();
                    }
                    await shown(!how.includes('no swap'));
                }

                onThread(1);
                await shown();
                assert.deepEqual(gpu.errors, []);
                // And a draw for each frame shown.
                assert.equal(gpu.count('draw'), draws + shows, 'every draw is sent, once');
                await end();
                assert.deepEqual(held.named(), []);
            });
        }
    }
}

for (const where of PLACES)
{
    test(`drawn on the ${where}: a flush that ends late submits no frame but its own`,
        { timeout: 30_000 }, async t=>{
            const { gpu, held, process, end } = await runOn(t, where, { pipelineDelayMs: 30 });
            const { api, guest } = await process();
            const table = api.create('opengl', { present: ()=>{} }).table;
            /** @param {string} name @param {number[]} args */
            const gl = (name, ...args)=>table[name].handler(args);
            const at = guest.allocate(0x1000);
            const data = guest.allocate(0x1000);
            const view = new DataView(guest.whole.buffer);
            gl('wglSetPixelFormat', HDC, 1, 0);
            assert.equal(gl('wglMakeCurrent', HDC, gl('wglCreateContext', HDC)), 1);
            /** A triangle from a buffer of its own, deleted at once. @param {number} equation */
            const drawn = equation=>{
                gl('glGenBuffersARB', 1, at);
                gl('glBindBufferARB', GL.ARRAY_BUFFER, view.getUint32(at, true));
                gl('glBufferDataARB', GL.ARRAY_BUFFER, 256, data, GL.STATIC_DRAW);
                gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
                gl('glEnableClientState', GL.VERTEX_ARRAY);
                gl('glEnable', GL.DEPTH_TEST);
                gl('glDepthFunc', equation);
                gl('glDrawArrays', GL.TRIANGLES, 0, 3);
                gl('glDeleteBuffersARB', 1, at);
            };
            /** @type {any[]} */
            const waits = [];
            [GL.LESS, GL.GREATER, GL.EQUAL, GL.LEQUAL, GL.GEQUAL].forEach(equation=>{
                drawn(equation);
                waits.push(gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100));
                drawn(equation);
                waits.push(gl('wglSwapBuffers', HDC));
            });
            await Promise.all(waits);
            await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
            assert.deepEqual(gpu.errors, []);
            assert.equal(gpu.count('draw'), 10 + 5, 'every draw, and one for each frame shown');
            await end();
            assert.deepEqual(held.named(), []);
        });
}

for (const where of PLACES)
{
    test(`drawn on the ${where}: a context that never swaps is sent as another shows its frames,`
        + ' and holds nothing of them for good', { timeout: 30_000 }, async t=>{
        const { gpu, process } = await runOn(t, where);
        const { api, guest, onThread } = await process();
        const table = api.create('opengl', { present: ()=>{} }).table;
        /** @param {string} name @param {number[]} args */
        const gl = (name, ...args)=>table[name].handler(args);
        const at = guest.allocate(0x1000);
        const data = guest.allocate(0x1000);
        onThread(1);
        gl('wglSetPixelFormat', HDC, 1, 0);
        const [loading, shown] = [gl('wglCreateContext', HDC), gl('wglCreateContext', HDC)];
        assert.equal(gl('wglMakeCurrent', HDC, loading), 1);
        onThread(2);
        assert.equal(gl('wglMakeCurrent', HDC, shown), 1);
        const draw = ()=>{
            gl('glGenBuffersARB', 1, at);
            gl('glBindBufferARB', GL.ARRAY_BUFFER,
                new DataView(guest.whole.buffer).getUint32(at, true));
            gl('glBufferDataARB', GL.ARRAY_BUFFER, 256, data, GL.STATIC_DRAW);
            gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
            gl('glEnableClientState', GL.VERTEX_ARRAY);
            gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            gl('glDeleteBuffersARB', 1, at);
        };
        const FRAMES = 60;
        for (let frame = 0; frame < FRAMES; frame++)
        {
            [1, 2].forEach(thread=>{
                onThread(thread);
                draw();
            });
            assert.equal(await gl('wglSwapBuffers', HDC), 1);
        }
        await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
        // Each frame draws one, shows it, and has one of the other context's beside it.
        const sent = gpu.count('draw');
        assert.ok(sent > 3 * FRAMES - 12, `${sent} draws sent of ${3 * FRAMES}`);
        const named = gpu.calls.filter(call=>call.createBuffer?.descriptor.label
            ?.startsWith('gl-buffer') && !call.createBuffer.destroyed);
        assert.ok(named.length < 2 * 12, `${named.length} deleted buffers held of ${2 * FRAMES}`);
    });

    for (const from of ['a buffer', 'the calls'])
    {
        test(`drawn on the ${where}: vertices from ${from} rewritten for each draw are each draw's`
            + ' own, over the frames another context shows', { timeout: 30_000 }, async t=>{
            const { gpu, held, process, end } = await runOn(t, where);
            const { api, guest, onThread } = await process();
            const table = api.create('opengl', { present: ()=>{} }).table;
            /** @param {string} name @param {number[]} args */
            const gl = (name, ...args)=>table[name].handler(args);
            const at = guest.allocate(0x1000);
            const buffered = from === 'a buffer';
            const data = guest.allocate(24);
            const DRAWS = 24;
            // A few such draws fill the ring that vertices given by calls go through.
            const given = buffered ? 3 : 3 << 13;
            onThread(1);
            gl('wglSetPixelFormat', HDC, 1, 0);
            const [drawing, other] = [gl('wglCreateContext', HDC), gl('wglCreateContext', HDC)];
            assert.equal(gl('wglMakeCurrent', HDC, drawing), 1);
            if (buffered)
            {
                gl('glGenBuffersARB', 1, at);
                gl('glBindBufferARB', GL.ARRAY_BUFFER,
                    new DataView(guest.whole.buffer).getUint32(at, true));
            }
            onThread(2);
            assert.equal(gl('wglMakeCurrent', HDC, other), 1);
            /** What each draw reads first, as the queue has it when it is submitted.
             * @type {number[]} */
            const read = [];
            let seen = gpu.calls.length;
            const { submit } = gpu.queue;
            gpu.queue.submit = (/** @type {any[]} */ buffers)=>{
                for (; seen < gpu.calls.length; seen++)
                {
                    const { op, slot, buffer, offset = 0 } = gpu.calls[seen];
                    if (op === 'setVertexBuffer' && slot === 0)
                    {
                        read.push(buffer.bytes?.[offset]);
                    }
                }
                submit(buffers);
            };
            for (let draw = 1; draw <= DRAWS; draw++)
            {
                onThread(1);
                if (buffered)
                {
                    guest.whole.fill(draw, data, data + 24);
                    gl('glBufferDataARB', GL.ARRAY_BUFFER, 24, data, GL.STREAM_DRAW);
                    gl('glEnableClientState', GL.VERTEX_ARRAY);
                    gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
                    gl('glDrawArrays', GL.TRIANGLES, 0, 3);
                }
                else
                {
                    gl('glBegin', GL.TRIANGLES);
                    for (let vertex = 0; vertex < given; vertex++)
                    {
                        gl('glVertex2f', draw * 0x01010101, 0);
                    }
                    gl('glEnd');
                }
                onThread(2);
                gl('glClear', GL.COLOR_BUFFER_BIT);
                assert.equal(await gl('wglSwapBuffers', HDC), 1);
                await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
            }
            onThread(1);
            assert.equal(await gl('wglSwapBuffers', HDC), 1);
            await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
            assert.deepEqual(read, Array.from({ length: DRAWS }, (_, k)=>k + 1));
            assert.deepEqual(gpu.errors, []);
            await end();
            assert.deepEqual(held.named(), []);
        });
    }
}
