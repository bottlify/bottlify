/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Client ranges of draws that draw nothing. The engine names a range by its address once it was
 * handed over, so one rule holds: what the engine counts as kept the drawing side has taken
 * before anything may leave the draw. A ring's record is taken at its turn; the wire's draw is
 * left before that only where the engine's model leaves it by the same condition. Every such way
 * out is listed here from the code, each with a case: a new one without fails.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GL } from '../opengl/constants.js';
import { PASSED } from '../opengl/commands.js';
import { glTraffic } from './gl-traffic.fixture.js';

/** @typedef {import('./gl-traffic.fixture.js').Stage} Stage */
/** @typedef {{ mode?: number, count?: number, instances?: number }} How */
/** @typedef {(stage: Stage, how?: How) => void} Draw */
/** @typedef {(stage: Stage, draw: (how?: How) => void) => void} Around */

const INDICES = 0x210000;
const VERTICES = 0x220000;
/** The indices drawn; the second names the last vertex, so that the first two reach them all. */
const SPAN = 2049;

/**
 * Two frames of a draw under `around`, then five of it plain: the worker's word that it lacks a
 * range is read at a swap, so two more may be lost.
 *
 * @param {Draw} draw @param {Around} around
 */
async function played(draw, around){
    /** What was said in each plain frame, and what the device drew. @type {string[][]} */
    const said = [];
    /** @type {number[]} */
    const drawn = [];
    /** @type {string[]} */
    let losses = [];
    await glTraffic({ textures: 0, frames: 0, passed: PASSED.bound,
        lose: detail=>void losses.push(detail),
        scene: async stage=>{
            const { gl, view, writing, swap, gpu } = stage;
            writing(INDICES, SPAN * 4);
            writing(VERTICES, SPAN * 8);
            for (let k = 0; k < SPAN; k++)
            {
                view.setUint32(INDICES + k * 4, k === 1 ? SPAN - 1 : k, true);
                view.setFloat32(VERTICES + k * 8, k % 64, true);
                view.setFloat32(VERTICES + k * 8 + 4, k % 48, true);
            }
            gl('glEnableClientState', GL.VERTEX_ARRAY);
            for (let frame = 0; frame < 7; frame++)
            {
                gl('glClear', GL.COLOR_BUFFER_BIT);
                losses = [];
                const made = gpu.stats.draws;
                frame < 2 ? around(stage, how=>draw(stage, how)) : draw(stage);
                await swap();
                if (frame >= 2)
                {
                    said.push(losses);
                    drawn.push(gpu.stats.draws - made);
                }
            }
        } });
    return { said, drawn };
}

/** The two roads a draw of client indices comes by. @type {Record<string, Draw>} */
const ROADS = {
    // Its vertices in a buffer object, as the routine that writes the record asks.
    'a ring\'s record': ({ gl, view, ringDraw }, { mode, count = SPAN } = {})=>{
        gl('glGenBuffersARB', 1, 0x3900);
        gl('glBindBufferARB', GL.ARRAY_BUFFER, view.getUint32(0x3900, true));
        gl('glBufferDataARB', GL.ARRAY_BUFFER, SPAN * 8, VERTICES, GL.STATIC_DRAW);
        gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
        ringDraw(INDICES, count, mode);
        gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
    },
    'the wire': ({ gl }, { mode = GL.TRIANGLES, count = SPAN, instances } = {})=>{
        gl('glVertexPointer', 2, GL.FLOAT, 0, VERTICES);
        instances === undefined
            ? gl('glDrawElements', mode, count, GL.UNSIGNED_INT, INDICES)
            : gl('glDrawElementsInstanced', mode, count, GL.UNSIGNED_INT, INDICES, instances);
    },
};

/** @param {[string, string]} calls  on and off @param {number[]} args @returns {Around} */
const between = ([on, off], ...args)=>({ gl }, draw)=>{
    gl(on, ...args);
    draw();
    gl(off, ...off === 'glEnd' ? [] : args);
};

/** @type {Around} */
const intoNothing = ({ gl, view }, draw)=>{
    gl('glGenFramebuffersEXT', 1, 0x3980);
    gl('glBindFramebufferEXT', GL.FRAMEBUFFER, view.getUint32(0x3980, true));
    draw();
    gl('glBindFramebufferEXT', GL.FRAMEBUFFER, 0);
};

/** @type {Around} */
const ofDoubles = ({ gl }, draw)=>{
    // No layout of the device's has them: the vertices are assembled one by one.
    gl('glEnableClientState', GL.NORMAL_ARRAY);
    gl('glNormalPointer', GL.DOUBLE, 0, VERTICES);
    draw();
    gl('glDisableClientState', GL.NORMAL_ARRAY);
};

/** @type {Around} */
const ofGoneBuffer = ({ gl, view }, draw)=>{
    gl('glGenBuffersARB', 1, 0x3a00);
    gl('glBindBufferARB', GL.ARRAY_BUFFER, view.getUint32(0x3a00, true));
    gl('glBufferDataARB', GL.ARRAY_BUFFER, SPAN * 12, VERTICES, GL.STATIC_DRAW);
    gl('glNormalPointer', GL.FLOAT, 0, 0);
    gl('glEnableClientState', GL.NORMAL_ARRAY);
    gl('glDeleteBuffersARB', 1, 0x3a00);
    draw();
    gl('glDisableClientState', GL.NORMAL_ARRAY);
};

/**
 * Every way out before the ranges are taken, by its condition in the code: its case, or why no
 * draw of kept ranges comes by it.
 *
 * @type {Record<string, Around | string>}
 */
const WAYS = {
    // context-arrays.js, on both sides alike.
    '!coreAllows(mode)': 'a core profile draws no client indices',
    'count < 0 || instancing.instances < 0': (_, draw)=>draw({ count: -1 }),
    '!INDEX_TYPES.has(type) || !PRIMITIVE_MODES.has(mode)': (_, draw)=>draw({ mode: 99 }),
    'kernel.inPrimitive() || !takesMode(mode)': between(['glBegin', 'glEnd'], GL.POINTS),
    '!kernel.side.drawComplete()': intoNothing,
    'restarting(name, mode, count, type, indices, from, baseVertex, instancing)':
        between(['glEnable', 'glDisable'], GL.PRIMITIVE_RESTART),
    'made': 'the draw is made',
    '!list': 'there is no guest memory to keep ranges of',
    '!kernel.drawArrays': 'there is no device to keep ranges for',
    '!readable(arrays[0].pointer.buffer)': ofGoneBuffer,
    'typeof supplied === \'number\' && !readable(bound)': 'a buffer deleted is unbound',
    // gpu.js, where `gpu-model.js` has the same.
    '!recordingInto(context)': 'a context with no drawable: the model asks the same',
    '!layout': ofDoubles,
    'request.count === 0': (_, draw)=>draw({ count: 0 }),
    'buffer !== 0 && !request.bufferObject(buffer)': ofGoneBuffer,
    'request.indices?.bytes === null && !keptList': 'the range is not here: `unkept` is said',
    'instances === 0': (_, draw)=>draw({ instances: 0 }),
};

/** Ways out after they are, which any number may be added to: some of each kind.
 * @type {Record<string, Around>} */
const AFTER = {
    'the vertex array off': ({ gl }, draw)=>{
        gl('glDisableClientState', GL.VERTEX_ARRAY);
        draw();
        gl('glEnableClientState', GL.VERTEX_ARRAY);
    },
    'too few vertices for a primitive': (_, draw)=>draw({ mode: GL.TRIANGLE_STRIP, count: 2 }),
    'both faces culled': ({ gl }, draw)=>{
        gl('glEnable', GL.CULL_FACE);
        gl('glCullFace', GL.FRONT_AND_BACK);
        draw();
        gl('glCullFace', GL.BACK);
        gl('glDisable', GL.CULL_FACE);
    },
    'a list compiled': ({ gl }, draw)=>{
        gl('glNewList', 1, GL.COMPILE);
        draw();
        gl('glEndList');
    },
    'flat shading': ({ gl }, draw)=>{
        gl('glShadeModel', GL.FLAT);
        draw();
        gl('glShadeModel', GL.SMOOTH);
    },
};

for (const [road, draw] of Object.entries(ROADS))
{
    /** @type {Promise<{ said: string[][], drawn: number[] }> | null} */
    let plain = null;
    for (const [why, around] of [...Object.entries(WAYS), ...Object.entries(AFTER)])
    {
        if (typeof around === 'string')
        {
            continue;
        }
        test(`a draw by ${road} left for \`${why}\` leaves its ranges kept on both sides`,
            async()=>{
                plain ??= played(draw, (_, made)=>made());
                const expected = await plain;
                assert.deepEqual(expected.said.flat(), []);
                assert.ok(expected.drawn[0] > 0);
                assert.deepEqual(await played(draw, around), expected);
            });
    }

    test(`a range by ${road} the worker had no room for is handed again and drawn from then on`,
        async()=>{
            let refused = 0;
            const { said, drawn } = await played(draw, ({ backend }, made)=>{
                const { createDynamicBuffer } = backend;
                backend.createDynamicBuffer = (/** @type {any} */ descriptor)=>{
                    if (/kept-client/.test(descriptor.label) && refused < 2)
                    {
                        refused++;
                        throw Object.assign(new RangeError('no room'), { name: 'NoRoom' });
                    }
                    return createDynamicBuffer(descriptor);
                };
                made();
            });
            assert.ok(refused > 0);
            assert.deepEqual([said.at(-1), drawn.at(-1)],
                [[], (await played(draw, (_, made)=>made())).drawn.at(-1)]);
        });
}

test('a range whose new bytes the worker had no room for is not drawn as it was', async()=>{
    /** @type {any} */
    let copy = null;
    /** Whether the copy holds the new bytes as each frame begins. @type {boolean[]} */
    const fresh = [];
    let writes = 0;
    const { said } = await played((stage, how)=>{
        if (copy)
        {
            fresh.push(new DataView(copy.gpu.bytes.buffer).getFloat32(0, true) === 77);
        }
        ROADS['the wire'](stage, how);
    }, ({ backend, view, writing }, made)=>{
        const { createDynamicBuffer } = backend;
        backend.createDynamicBuffer = (/** @type {any} */ descriptor)=>{
            const buffer = createDynamicBuffer(descriptor);
            if (/kept-client/.test(descriptor.label) && descriptor.size >= SPAN * 8 && !copy)
            {
                copy = buffer;
                const { replace } = buffer;
                buffer.replace = (/** @type {any[]} */ ...given)=>{
                    if (++writes === 2)
                    {
                        throw Object.assign(new RangeError('no room'), { name: 'NoRoom' });
                    }
                    return replace.apply(buffer, given);
                };
            }
            return buffer;
        };
        if (copy)
        {
            writing(VERTICES, 4);
            view.setFloat32(VERTICES, 77, true);
        }
        made();
    });
    assert.ok(writes >= 3, `${writes} writes`);
    assert.equal(fresh.at(-1), true);
    assert.deepEqual(said.at(-1), []);
});

/** The conditions that leave a function before `until`, casts left out.
 * @param {string} file @param {string} start @param {string} [until] */
function waysOut(file, start, until){
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    const from = source.indexOf(start);
    const margin = /^ */.exec(source.slice(source.lastIndexOf('\n', from) + 1))?.[0] ?? '';
    const whole = source.slice(from, source.indexOf(`\n${margin}}`, from));
    assert.ok(from >= 0 && (until === undefined || whole.includes(until)), `${start}, ${until}`);
    const lines = (until === undefined ? whole : whole.slice(0, whole.indexOf(until)))
        .replace(/\/\*\*.*?\*\//gs, '').split('\n');
    /** @type {string[]} */
    const found = [];
    lines.forEach((line, at)=>{
        if (!/^\s*(?:return|throw)\b/.test(line))
        {
            return;
        }
        let first = at - 1;
        while (first > 0 && !/^\s*if \(/.test(lines[first]))
        {
            first--;
        }
        const depth = (/** @type {string} */ text)=>/^ */.exec(text)?.[0].length ?? 0;
        if (depth(lines[first]) < depth(line) && first > 0)
        {
            const text = lines.slice(first, at).map(one=>one.trim()).join(' ');
            found.push(text.slice(4, text.indexOf(' {')).replace(/\)$/, '')
                .replace(/\(\s*\((arrays\[0\]\.pointer)\)/, '($1').replace(/\s+/g, ' '));
        }
    });
    return found;
}

test('every way out of a draw before its client ranges are taken is known here', ()=>{
    const found = [
        ...waysOut('../opengl/context-arrays.js', 'function drawElementsWith('),
        ...waysOut('../opengl/context-arrays.js', 'function drawFromArrays('),
        ...waysOut('../opengl/gpu.js', 'const drawArrays = (context, request, scene)=>'),
        ...waysOut('../opengl/gpu.js', 'const drawArraysNumbered = (context, request, scene)=>',
            'slots[index] = slotBound('),
    ];
    assert.deepEqual([...new Set(found)].sort(), Object.keys(WAYS).sort());
});
