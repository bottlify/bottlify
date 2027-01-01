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
import { GL_PLACES, floatBits, runOn } from '../gpu-programs.fixture.js';
import { GL } from './constants.js';

/** Whether a frame shown, and one cleared, is a draw there: in Rust neither is.
 * @param {typeof GL_PLACES[number]} where */
const alsoDraws = where=>where !== 'graphics worker' && where !== 'engine thread in Rust';

const HDC = 0x900d;

/**
 * The device's shaders take `ms` to compile: what a recording's pipelines wait for.
 *
 * @param {any} gpu @param {number} ms
 */
function compilesFor({ device }, ms){
    const { createShaderModule } = device;
    device.createShaderModule = (/** @type {any} */ descriptor)=>{
        const module = createShaderModule(descriptor);
        const { getCompilationInfo } = module;
        module.getCompilationInfo = async()=>{
            await new Promise(resolve=>{
                setTimeout(resolve, ms);
            });
            return getCompilationInfo();
        };
        return module;
    };
}

for (const where of GL_PLACES)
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
                        shows += Number(alsoDraws(where));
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
                        draws += Number(alsoDraws(where));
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

for (const where of GL_PLACES)
{
    test(`drawn on the ${where}: a flush that ends late submits no frame but its own`,
        { timeout: 30_000 }, async t=>{
            const { gpu, held, process, end } = await runOn(t, where);
            compilesFor(gpu, 30);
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
            assert.equal(gpu.count('draw'), 10 + (alsoDraws(where) ? 5 : 0),
                'every draw, and one for each frame shown');
            await end();
            assert.deepEqual(held.named(), []);
        });
}

for (const where of GL_PLACES)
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
        const all = (alsoDraws(where) ? 3 : 2) * FRAMES;
        assert.ok(sent > all - 12, `${sent} draws sent of ${all}`);
        const named = gpu.calls.filter(call=>call.createBuffer?.descriptor.label
            ?.startsWith('gl-buffer') && !call.createBuffer.destroyed);
        assert.ok(named.length < 2 * 12, `${named.length} deleted buffers held of ${2 * FRAMES}`);
    });

    for (const from of ['a buffer', 'the calls', 'arrays of the program'])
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
            const arrays = from === 'arrays of the program';
            const DRAWS = 24;
            // A few such draws fill the ring that vertices given by calls go through, and more
            // than fill the room the renderer in Rust has for what no buffer holds.
            const given = buffered ? 3 : arrays ? 1 << 18 : 3 << 13;
            const data = guest.allocate(arrays ? given * 8 : 24);
            const indices = guest.allocate(12);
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
            /** How far apart the first and the last vertex of each indexed draw are.
             * @type {number[]} */
            const apart = [];
            /** @type {any} */
            let indexed = null;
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
                    if (op === 'setIndexBuffer')
                    {
                        indexed = gpu.calls[seen];
                    }
                    if (op === 'drawIndexed')
                    {
                        const wide = indexed.format === 'uint32';
                        const index = (/** @type {number} */ k)=>{
                            const bytes = indexed.buffer.bytes;
                            const view = new DataView(bytes.buffer, bytes.byteOffset);
                            const place = (indexed.offset ?? 0)
                                + (gpu.calls[seen].args[2] + k) * (wide ? 4 : 2);
                            return wide ? view.getUint32(place, true)
                                : view.getUint16(place, true);
                        };
                        apart.push(index(2) - index(0));
                    }
                }
                submit(buffers);
            };
            new DataView(guest.whole.buffer).setUint32(indices + 4, 1, true);
            new DataView(guest.whole.buffer).setUint32(indices + 8, given - 1, true);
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
                else if (arrays)
                {
                    guest.whole.fill(draw, data, data + given * 8);
                    gl('glEnableClientState', GL.VERTEX_ARRAY);
                    gl('glVertexPointer', 2, GL.FLOAT, 0, data);
                    gl('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_INT, indices);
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
            assert.deepEqual(apart, Array(arrays ? DRAWS : 0).fill(given - 1));
            assert.deepEqual(gpu.errors, []);
            await end();
            assert.deepEqual(held.named(), []);
        });
    }
}

/** What a program that draws and never swaps does between its draws. */
const NEVER_SHOWN = {
    'draws alone': { rounds: 400, draws: 200, size: 0, texels: 0 },
    'a large buffer written again for each': { rounds: 400, draws: 1, size: 1 << 20, texels: 0 },
    'a texture written again for each': { rounds: 400, draws: 1, size: 0, texels: 512 },
};

for (const where of GL_PLACES)
{
    for (const [what, { rounds, draws, size, texels }] of Object.entries(NEVER_SHOWN))
    {
        test(`drawn on the ${where}: one context that never swaps is sent as it fills: ${what}`,
            { timeout: 60_000 }, async t=>{
                const { gpu, process } = await runOn(t, where, { quiet: true });
                const { api, guest, caughtUp } = await process();
                const opengl = api.create('opengl', { present: ()=>{} });
                const { table } = opengl;
                /** @param {string} name @param {number[]} args */
                const gl = (name, ...args)=>table[name].handler(args);
                const at = guest.allocate(0x1000);
                const data = guest.allocate(1 << 20);
                gl('wglSetPixelFormat', HDC, 1, 0);
                assert.equal(gl('wglMakeCurrent', HDC, gl('wglCreateContext', HDC)), 1);
                gl('glGenBuffersARB', 1, at);
                gl('glBindBufferARB', GL.ARRAY_BUFFER,
                    new DataView(guest.whole.buffer).getUint32(at, true));
                gl('glBufferDataARB', GL.ARRAY_BUFFER, size || 256, data, GL.STREAM_DRAW);
                gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
                gl('glEnableClientState', GL.VERTEX_ARRAY);
                if (texels)
                {
                    gl('glEnable', GL.TEXTURE_2D);
                    gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
                    gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, texels, texels, 0, GL.RGBA,
                        GL.UNSIGNED_BYTE, data);
                }
                /** The draws of the largest submit, and those submitted. */
                let most = 0;
                let sent = 0;
                const { submit } = gpu.queue;
                gpu.queue.submit = (/** @type {any[]} */ buffers)=>{
                    most = Math.max(most, gpu.stats.draws - sent);
                    sent = gpu.stats.draws;
                    submit(buffers);
                };
                for (let round = 0; round < rounds; round++)
                {
                    if (size)
                    {
                        gl('glBufferDataARB', GL.ARRAY_BUFFER, size, data, GL.STREAM_DRAW);
                    }
                    if (texels)
                    {
                        gl('glTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, texels, texels, GL.RGBA,
                            GL.UNSIGNED_BYTE, data);
                    }
                    for (let draw = 0; draw < draws; draw++)
                    {
                        gl('glColor4ub', draw & 255, 0, 0, 255);
                        gl('glDrawArrays', GL.TRIANGLES, 0, 3);
                    }
                    // The program's thread yields now and then, and the replays run.
                    await new Promise(resolve=>{
                        setImmediate(resolve);
                    });
                    await caughtUp(opengl);
                }
                await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
                assert.ok(most < rounds * draws / 2, `${most} draws of ${rounds * draws} sent`
                    + ' at once');
                assert.equal(gpu.stats.draws, rounds * draws, 'every draw is sent, once');
            });
    }
}

test('one turn of the program holds no more than a recording may: the call that fills it waits',
    { timeout: 60_000 }, async t=>{
        const { gpu, process } = await runOn(t, 'engine thread', { quiet: true });
        const { api, guest } = await process();
        const table = api.create('opengl', { present: ()=>{} }).table;
        const at = guest.allocate(0x1000);
        const data = guest.allocate(1 << 20);
        /** A thread goes on at once unless a call made it wait.
         * @param {string} name @param {number[]} args */
        const gl = (name, ...args)=>table[name].handler(args);
        gl('wglSetPixelFormat', HDC, 1, 0);
        assert.equal(gl('wglMakeCurrent', HDC, gl('wglCreateContext', HDC)), 1);
        gl('glGenBuffersARB', 1, at);
        gl('glBindBufferARB', GL.ARRAY_BUFFER,
            new DataView(guest.whole.buffer).getUint32(at, true));
        gl('glEnableClientState', GL.VERTEX_ARRAY);
        const DRAWS = 400;
        let most = 0;
        for (let draw = 1; draw <= DRAWS; draw++)
        {
            for (const answer of [
                gl('glBufferDataARB', GL.ARRAY_BUFFER, 1 << 20, data, GL.STREAM_DRAW),
                gl('glVertexPointer', 2, GL.FLOAT, 0, 0),
                gl('glDrawArrays', GL.TRIANGLES, 0, 3)])
            {
                if (answer instanceof Promise)
                {
                    assert.equal(await answer, 0);
                }
            }
            most = Math.max(most, draw - gpu.stats.draws);
        }
        assert.ok(most < 40, `${most} draws of a megabyte each waited`);
        await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
        assert.equal(gpu.stats.draws, DRAWS, 'every draw is sent, once');
    });

for (const where of GL_PLACES)
{
    test(`drawn on the ${where}: what waits for a shader to compile holds no more than a recording`
        + ' may', { timeout: 60_000 }, async t=>{
        const { gpu, held, process } = await runOn(t, where, { quiet: true });
        compilesFor(gpu, 500);
        const { api, guest } = await process();
        const table = api.create('opengl', { present: ()=>{} }).table;
        /** @param {string} name @param {number[]} args */
        const gl = (name, ...args)=>table[name].handler(args);
        const at = guest.allocate(0x1000);
        const data = guest.allocate(1 << 20);
        gl('wglSetPixelFormat', HDC, 1, 0);
        assert.equal(gl('wglMakeCurrent', HDC, gl('wglCreateContext', HDC)), 1);
        gl('glGenBuffersARB', 1, at);
        gl('glBindBufferARB', GL.ARRAY_BUFFER,
            new DataView(guest.whole.buffer).getUint32(at, true));
        gl('glEnableClientState', GL.VERTEX_ARRAY);
        const DRAWS = 200;
        let most = 0;
        for (let draw = 0; draw < DRAWS; draw++)
        {
            for (const answer of [
                gl('glBufferDataARB', GL.ARRAY_BUFFER, 1 << 20, data, GL.STREAM_DRAW),
                gl('glVertexPointer', 2, GL.FLOAT, 0, 0),
                gl('glDrawArrays', GL.TRIANGLES, 0, 3)])
            {
                await answer;
            }
            await new Promise(resolve=>{
                setImmediate(resolve);
            });
            most = Math.max(most, held.all().buffers.bytes);
        }
        await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
        most = Math.max(most, held.all().buffers.bytes);
        assert.ok(most < 64 << 20, `${most >> 20} MB of buffers held at once`);
        assert.equal(gpu.stats.draws, DRAWS, 'every draw is sent, once');
        assert.deepEqual(gpu.errors, []);
    });
}
