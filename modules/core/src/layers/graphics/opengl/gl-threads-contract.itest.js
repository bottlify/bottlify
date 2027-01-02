/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The OpenGL command ring with two threads, as a gate: whatever two threads
 * do with their contexts, interleaved however a scheduler interleaves them,
 * each context is left as the same calls made at once would leave it, and the
 * GPU is given what it would be given.
 *
 * A context's ring is its own, written by the routines of the thread it is
 * current on and played by that thread's next call into the host. So what is
 * at stake with two threads is everything a call of one thread does while the
 * other's ring holds calls it has not played: a make-current, a release or a
 * delete of either context -- refused or not -- from either thread, contexts
 * moved from one thread to the other, a thread with none, a thread stopped in
 * the middle of a routine -- before its record is whole, while it copies --
 * while the other runs, and between glBegin and glEnd; and, with the two
 * contexts sharing their objects, textures and buffer objects made, filled,
 * set and drawn from by both, uploads and draws among them.
 *
 * GL makes a change to a shared object certain to reach another context only
 * once the context that made it has flushed or finished (the specification's
 * appendix on shared objects), so the programs hand the objects from one
 * context to the other through glFlush or glFinish, and use them freely in
 * between. A hand-over with neither the specification leaves undefined; the
 * ring still leaves it as the calls made at once would (the test at the end).
 *
 * Each program runs on two libraries over one processor's memory: one with
 * every call its export's handler, made at the moment the program makes it;
 * the other with the routines the seam places, run by the real processor
 * with the calling thread's TEB behind `fs:` -- in slices, so that a thread
 * may stop inside a routine, often walked through it a few instructions at a
 * time, while the other calls into the host. The kernel's scheduler never
 * ends a slice there (`atomicCode`); the ring is meant not to need it, a
 * record counting once its length, written last, is there.
 *
 * Compared: every answer and what a getter wrote, the error flag, every piece
 * of state a getter reaches on each context at the end, what was reported,
 * and what was drawn -- on the processor, each frame as presented; on a
 * device, here and through a graphics worker, every draw the GPU is given, as
 * it reads it at its submit.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { GL } from './constants.js';
import { GL_BLOCK, SHADOW } from '../seam/block.js';
import { TEB_GL_CONTEXT } from '../seam/routines/assemble.js';
import * as cork from '../../../../../cork/src/index.js';
import {
    DATA, ARRAYS, KEPT_INDICES, KEPT_COUNT, HDCS, SIDE, FORMAT, TEBS, WHOLE, u32, f, random, pair,
    VERTICES, VERTEX_BYTES, INDICES, vertexBytes, indexBytes, generate, standOn,
} from '../../../gl-threads.fixture.js';

const { machine, play } = standOn(cork);

/** @typedef {import('../../../gl-threads.fixture.js').Mode} Mode */
/** @typedef {import('../../../gl-threads.fixture.js').Step} Step */

/** With the core in Rust on the engine's side there is a worker that draws (`MODELS`). */
const MODES = /** @type {Mode[]} */ (process.env.BOTTLIFY_GL_MODELS
    ? ['worker', 'compare', 'place'] : ['processor', 'device', 'worker', 'compare', 'place']);
/** The programs each mode runs: as many seeds as a gate's minute allows on each. */
const SEEDS = /** @type {Record<Mode, number>} */ ({ processor: 120, device: 80, worker: 40,
    compare: 40, place: 40 });
const STEPS = 300;
/** How that worker has the rings, beside by copies. @type {Partial<Record<Mode, string>>} */
const WAYS = { compare: ', the rings compared with their copies,',
    place: ' that plays the rings where they lie' };

for (const mode of /** @type {Mode[]} */ (MODES))
{
    test(`two threads drawing through the ring ${mode === 'processor' ? 'on the processor'
        : mode === 'device' ? 'on a device' : `through a graphics worker${WAYS[mode] ?? ''}`} leave`
        + ' their contexts'
        + ' and the picture as every call made at once would', { timeout: 600000 }, async()=>{
        /** @type {string[]} */
        const wrong = [];
        const total = { taken: 0, trapped: 0, inside: 0, reserved: 0, draws: 0, presented: 0,
            left: 0, inRing: 0 };
        for (let seed = 0; seed < SEEDS[mode]; seed++)
        {
            const shared = seed % 2 === 1;
            const outcome = await play(generate(seed, STEPS, shared), shared, mode);
            wrong.push(...outcome.wrong.slice(0, 3).map(line=>`seed ${seed}`
                + `${shared ? ' (shared)' : ''}: ${line}`));
            total.taken += outcome.taken;
            total.trapped += outcome.trapped;
            total.inside += outcome.stops.inside;
            total.reserved += outcome.stops.reserved;
            total.draws += outcome.draws;
            total.presented += outcome.presented;
            total.left += outcome.left;
            total.inRing += outcome.inRing;
        }
        assert.deepEqual(wrong, [],
            'the ring leaves both threads\' contexts as calls made at once');
        // Not vacuous: the routines took the calls, threads stood inside them
        // -- with their space taken -- while the other ran, and frames were drawn.
        assert.ok(total.taken > 10 * total.trapped, `${total.taken} taken in the guest, `
            + `${total.trapped} left to the host`);
        assert.ok(total.inside > 0 && total.reserved > 0, `${total.inside} stops inside a routine, `
            + `${total.reserved} with its space taken`);
        assert.ok(total.presented > 0, 'frames were presented');
        if (mode !== 'processor')
        {
            assert.ok(total.draws > 0, 'the GPU was given draws');
        }
        assert.equal(total.inRing > SEEDS[mode], mode in WAYS, `${total.inRing} runs in the ring`);
        if (mode !== 'processor' && mode !== 'device')
        {
            // Runs in no doubt, played without some calls, among those played whole.
            assert.ok(total.left > total.taken / 100 && total.left < total.taken * 0.9,
                `${total.left} calls of ${total.taken} in runs of no doubt`);
        }
    });
}

/**
 * The engine plays a ring between its turns too (`drainRings`), at no call of the program's
 * and with a thread stopped anywhere: the same programs, a turn before one step in three.
 */
for (const mode of /** @type {Mode[]} */ (MODES))
{
    test(`rings played between the engine's turns leave what calls made at once would, ${mode}`,
        { timeout: 600000 }, async()=>{
            /** @type {string[]} */
            const wrong = [];
            let turned = 0;
            let inside = 0;
            for (let seed = 0; seed < SEEDS[mode] / 2; seed++)
            {
                const shared = seed % 2 === 1;
                const turns = random(3000 + seed);
                const outcome = await play(generate(2000 + seed, STEPS, shared, seed % 4 > 1),
                    shared, mode, ()=>(turns.below(3) === 0 ? 1 + turns.below(400) : 0));
                wrong.push(...outcome.wrong.slice(0, 3).map(line=>`seed ${2000 + seed}`
                    + `${shared ? ' (shared)' : ''}: ${line}`));
                turned += outcome.turned;
                inside += outcome.stops.inside;
            }
            assert.deepEqual(wrong, []);
            assert.ok(turned > 5 * SEEDS[mode] && inside > 0,
                `${turned} rings played between turns, ${inside} stops inside a routine`);
        });
}

test('a ring played between turns comes after those of the contexts sharing its objects', async()=>{
    /** @param {number} on @param {string} name @param {number[]} args @param {Uint8Array} [data]
     * @returns {Step} */
    const ring = (on, name, args, data)=>({ on, ring: name, args, data });
    const bytes = (/** @type {number} */ from)=>Uint8Array.from({ length: 16 }, (_, i)=>from + i);
    const steps = [
        ring(0, 'glBindBufferARB', [GL.ARRAY_BUFFER, 1]),
        ring(0, 'glBufferDataARB', [GL.ARRAY_BUFFER, 16, DATA[0], GL.STATIC_DRAW], bytes(1)),
        ring(1, 'glBindBufferARB', [GL.ARRAY_BUFFER, 1]),
        // Written into the store thread 0 made: with none there it is an error.
        ...Array.from({ length: 8 }, ()=>ring(1, 'glBufferSubDataARB',
            [GL.ARRAY_BUFFER, 0, 16, DATA[1]], bytes(50))),
        /** @type {Step} */ ({ on: 1, host: 'glGetError' }),
        /** @type {Step} */ ({ on: 1, host: 'glGetBufferSubDataARB',
            args: [GL.ARRAY_BUFFER, 0, 16, 'out'], out: 16 }),
    ];
    // Only thread 1's ring holds as many bytes as the turn asks for.
    const { wrong, turned } = await play(steps, true, 'processor',
        at=>(at === steps.length - 2 ? 160 : 0));
    assert.deepEqual(wrong, []);
    assert.equal(turned, 1);
});

/**
 * A ring's draw from client indices names them by their address where they lie
 * unwritten since before its routine copied them (`playRing`): the renderer keeps the
 * range, and is handed the copy where it does not yet. Whether the program rewrote them
 * between the call and the ring's play or not, the GPU is given the indices the call
 * copied, as a call made at once is.
 */
for (const mode of /** @type {Mode[]} */ (MODES.slice(-2)))
{
    test(`a ring's draws from client indices rewritten or not before it is played draw what`
        + ` the calls copied ${mode === 'device' ? 'on a device' : 'through a graphics worker'}`,
    { timeout: 600000 }, async()=>{
        /** @type {string[]} */
        const wrong = [];
        const named = { kept: 0, handed: 0, written: 0 };
        for (let seed = 0; seed < SEEDS[mode]; seed++)
        {
            const shared = seed % 2 === 1;
            const outcome = await play(generate(1000 + seed, STEPS, shared, true), shared, mode);
            wrong.push(...outcome.wrong.slice(0, 3).map(line=>`seed ${1000 + seed}`
                + `${shared ? ' (shared)' : ''}: ${line}`));
            for (const how of /** @type {const} */ (['kept', 'handed', 'written']))
            {
                named[how] += outcome.named[how];
            }
        }
        assert.deepEqual(wrong, [], 'the ring\'s draws give the GPU what the calls copied');
        // Not vacuous: draws named their indices by address, the copy handed and kept, and
        // indices written after the call went whole.
        assert.ok(named.kept > 0 && named.handed > 0 && named.written > 0,
            `ring draws by their indices' address: ${JSON.stringify(named)}`);
    });
}

/**
 * Batches of 16-bit indices one right behind another, an odd count in each, so that two share
 * a word of the program's memory: written batch by batch as a program streams them, and drawn
 * by each way a draw's indices go to the side that draws - in the record, named by their
 * address with the copy handed or kept, and lent by a call of the host's with a base vertex.
 */
for (const mode of /** @type {Mode[]} */ (MODES.slice(-2)))
{
    test(`batches of indices that share a word are drawn whole ${mode === 'device'
        ? 'on a device' : 'through a graphics worker'}`, async()=>{
        const SHORT = 9;
        // Long enough to be named by its address (`KEPT_RECORD_WORDS`).
        const LONG = 1023;
        /** @param {string} name @param {number[]} args @param {Uint8Array} [data] @returns {Step} */
        const ring = (name, args, data)=>({ on: 0, ring: name, args, budget: WHOLE, data });
        /** @type {Step[]} */
        const steps = [
            ring('glBindBufferARB', [GL.ARRAY_BUFFER, 1]),
            ring('glBufferDataARB', [GL.ARRAY_BUFFER, VERTICES * VERTEX_BYTES, DATA[0],
                GL.STATIC_DRAW], vertexBytes(3)),
            ring('glVertexPointer', [2, GL.FLOAT, VERTEX_BYTES, 0]),
            ring('glEnableClientState', [GL.VERTEX_ARRAY]),
        ];
        for (let round = 0; round < 15; round++)
        {
            let at = KEPT_INDICES[0] + 2;
            for (const [k, count] of [LONG, SHORT, SHORT, SHORT].entries())
            {
                // The rounds between draw what lies there: unwritten, it is handed, then kept.
                if (round % 5 === 0)
                {
                    steps.push({ on: 0, write: at,
                        data: Uint8Array.from(indexBytes(round * 7 + k, count), (byte, i)=>
                            (i % 2 ? byte : byte % (VERTICES - 3))) });
                }
                steps.push(ring('glDrawElements', [GL.TRIANGLES, count, GL.UNSIGNED_SHORT, at]));
                if (k !== 0)
                {
                    steps.push({ on: 0, host: 'glDrawElementsBaseVertex',
                        args: [GL.TRIANGLES, count, GL.UNSIGNED_SHORT, at, 2] });
                }
                at += 2 * count;
            }
            steps.push({ on: 0, host: 'wglSwapBuffers', args: [HDCS[0]] });
        }
        const outcome = await play(steps, false, mode);
        assert.deepEqual(outcome.wrong, []);
        assert.ok(outcome.named.kept > 0 && outcome.named.handed > 0, 'by their address too');
    });
}

/**
 * Indices rewritten in the ring, then a draw by them of vertices in the program's memory: the
 * routine leaves the draw to the host, which has to know which vertices they reach to lend
 * them, while the bytes of the buffer are the worker's.
 */
test('indices rewritten in the ring reach the vertices they name at the next draw', async()=>{
    /** @param {string} name @param {number[]} args @param {Uint8Array} [data] @returns {Step} */
    const ring = (name, args, data)=>({ on: 0, ring: name, args, budget: WHOLE, data });
    const words = (/** @type {number[]} */ list)=>new Uint8Array(Uint16Array.from(list).buffer);
    /** @type {Step[]} */
    const steps = [
        ring('glBindBufferARB', [GL.ELEMENT_ARRAY_BUFFER, 2]),
        ring('glBufferDataARB', [GL.ELEMENT_ARRAY_BUFFER, 12, DATA[0], GL.DYNAMIC_DRAW],
            words([0, 1, 2, 0, 1, 2])),
        ring('glBindBufferARB', [GL.ARRAY_BUFFER, 0]),
        ring('glVertexPointer', [2, GL.FLOAT, VERTEX_BYTES, ARRAYS[0]]),
        ring('glEnableClientState', [GL.VERTEX_ARRAY]),
    ];
    // Each further along the vertices than the last: a bound of the one before lends too few.
    for (let first = 3; first < VERTICES - 3; first += 2)
    {
        steps.push(ring('glBufferSubDataARB', [GL.ELEMENT_ARRAY_BUFFER, 6, 6, DATA[0]],
            words([first, first + 1, first + 2])),
        ring('glDrawElements', [GL.TRIANGLES, 6, GL.UNSIGNED_SHORT, 0]));
    }
    steps.push({ on: 0, host: 'wglSwapBuffers', args: [HDCS[0]] });
    const outcome = await play(steps, false, 'worker');
    assert.deepEqual(outcome.wrong, []);
    assert.ok(outcome.trapped > 0, 'the host made the draws');
    // Fetched once, and kept as the ring rewrites it from then on.
    assert.deepEqual(outcome.stores, { glDrawElements: 1 });
});

/**
 * A draw before glBufferData must still read the old bytes at submission.
 * Compare each draw alone with the whole run, including a large definition
 * followed by two small ones that give back its room.
 */
for (const mode of /** @type {Mode[]} */ (MODES.slice(-2)))
{
    test(`a draw before glBufferData reads the store it replaced, the room kept or not, `
        + `${mode === 'device' ? 'on a device' : 'through a graphics worker'}`, async()=>{
        const SIZE = VERTICES * VERTEX_BYTES;
        /** @param {number} size @param {number} fill @returns {Step} */
        const vertices = (size, fill)=>{
            const data = new Uint8Array(size);
            data.set(vertexBytes(fill).subarray(0, size));
            return { on: 0, ring: 'glBufferDataARB',
                args: [GL.ARRAY_BUFFER, size, DATA[0], GL.DYNAMIC_DRAW], budget: WHOLE, data };
        };
        /** @param {number} fill @returns {Step} */
        const indices = fill=>({ on: 0, ring: 'glBufferDataARB',
            args: [GL.ELEMENT_ARRAY_BUFFER, INDICES * 2, DATA[0], GL.STATIC_DRAW],
            budget: WHOLE, data: indexBytes(fill, INDICES) });
        /** @param {string} name @param {number[]} args @returns {Step} */
        const ring = (name, args)=>({ on: 0, ring: name, args, budget: WHOLE });
        const setup = [
            ring('glBindBufferARB', [GL.ARRAY_BUFFER, 1]),
            ring('glBindBufferARB', [GL.ELEMENT_ARRAY_BUFFER, 2]),
            ring('glVertexPointer', [2, GL.FLOAT, VERTEX_BYTES, 0]),
            ring('glColorPointer', [4, GL.UNSIGNED_BYTE, VERTEX_BYTES, 12]),
            ring('glEnableClientState', [GL.VERTEX_ARRAY]),
            ring('glEnableClientState', [GL.COLOR_ARRAY]),
            indices(7),
        ];
        const drawArrays = ring('glDrawArrays', [GL.TRIANGLES, 0, 6]);
        const drawElements = ring('glDrawElements', [GL.TRIANGLES, 6, GL.UNSIGNED_SHORT, 0]);
        /** @type {Step} */
        const rewrite = { on: 0, ring: 'glBufferSubDataARB',
            args: [GL.ARRAY_BUFFER, 0, 3 * VERTEX_BYTES, DATA[0]], budget: WHOLE,
            data: vertexBytes(40).subarray(0, 3 * VERTEX_BYTES) };
        // Each draw after the state it is made under, in order: the program's sequence.
        const draws = [
            [vertices(SIZE, 1), drawArrays],
            [vertices(SIZE, 2), drawElements, drawArrays],
            [indices(9), drawElements],
            [rewrite, drawArrays],
            [vertices(SIZE / 2, 3), drawArrays],
            [rewrite, drawArrays],
            [vertices(SIZE * 4, 4), drawArrays],
            [vertices(SIZE / 2 - 32, 5), drawArrays],
            [vertices(SIZE, 6), indices(11), drawElements],
        ];
        /** @type {Step[]} */
        const whole = [...setup];
        /** @type {Step[][]} */
        const state = [];
        for (const steps of draws)
        {
            whole.push(...steps);
            state.push([...whole]);
        }
        // The program's draws, the quads each present draws left out.
        const programDraws = (/** @type {string[]} */ reads)=>reads.filter(line=>
            !/^draw +uniforms/.test(line));
        const outcome = await play(whole, false, mode);
        assert.deepEqual(outcome.wrong, []);
        // What each draw is given alone: the program up to it, the draws before it left out.
        /** @type {string[]} */
        const alone = [];
        for (const [k, upTo] of state.entries())
        {
            const last = draws[k];
            const only = await play(upTo.filter((step, at)=>at >= upTo.length - last.length
                || (step !== drawArrays && step !== drawElements)), false, mode);
            alone.push(...programDraws(only.reads));
        }
        assert.equal(alone.length, 10, 'a draw a line, ten draws');
        assert.deepEqual(programDraws(outcome.reads), alone);
        // Not vacuous: the stores differ, so a draw that read a later one would show.
        assert.equal(new Set(alone).size, alone.length, 'each draw read bytes of its own');
    });
}

/**
 * The hand-over with no glFlush between: thread 0 changes a texture and a
 * buffer object of the two contexts' objects through its ring, and thread 1,
 * told by the program's own means -- an event, a flag -- reads them back
 * before thread 0 calls into the host again. Made at once, the changes are
 * there, and so they are through the ring: an entry plays the rings of the
 * contexts that share its objects and are current on other threads before
 * its own. GL promises the changes only after a flush; a program that relies
 * on less still sees what it saw with every call made at once.
 */
const UNFLUSHED = 'a change to a shared object waiting in one thread\'s ring is seen by the other '
    + 'thread\'s context with no glFlush between, as the calls made at once show it';
test(UNFLUSHED, async()=>{
    const { wrong } = await play([
        { on: 0, ring: 'glBindTexture', args: [GL.TEXTURE_2D, 1] },
        { on: 0, ring: 'glTexParameteri', args: [GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR] },
        { on: 0, ring: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, 1] },
        { on: 0, ring: 'glBufferDataARB', args: [GL.ARRAY_BUFFER, 16, DATA[0], GL.STATIC_DRAW],
            data: Uint8Array.from({ length: 16 }, (unused, i)=>i + 1) },
        { on: 1, ring: 'glBindTexture', args: [GL.TEXTURE_2D, 1] },
        { on: 1, host: 'glGetTexParameteriv', args: [GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, 'out'],
            out: 4 },
        { on: 1, ring: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, 1] },
        { on: 1, host: 'glGetBufferSubDataARB', args: [GL.ARRAY_BUFFER, 0, 16, 'out'], out: 16 },
    ], true, 'processor');
    assert.deepEqual(wrong, []);
});

const UNKEPT = 'buffers bound and arrays enabled that no draw of the ring reads';
/**
 * What the engine's own context leaves to its twin (`PASSED`) is known to it all the same: a
 * run its routines have all seen, its calls in an order that shows which object or unit each
 * reached. Each `round` is made until nothing of it is in doubt, then once more turned round.
 */
const LEFT = /** @type {Record<string, (first: boolean) => [string, ...number[]][]>} */ ({
    'state of a texture unit after the unit is chosen': first=>[0, 1].flatMap(unit=>{
        const on = (unit === 0) === first;
        return /** @type {[string, ...number[]][]} */ ([
            ['glActiveTextureARB', GL.TEXTURE0 + unit],
            [on ? 'glEnable' : 'glDisable', GL.TEXTURE_2D],
            ['glTexEnvi', GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, on ? GL.REPLACE : GL.MODULATE],
            ['glTexGeni', GL.S, GL.TEXTURE_GEN_MODE, on ? GL.OBJECT_LINEAR : GL.EYE_LINEAR],
            ['glMatrixMode', GL.TEXTURE],
            ['glLoadIdentity'],
            ...(on ? [(['glScalef', f(2), f(2), f(2)])]
                : []),
        ]);
    }),
    'parameters of the texture bound': first=>[1, 2].flatMap(name=>
        /** @type {[string, ...number[]][]} */ ([
            ['glBindTexture', GL.TEXTURE_2D, name],
            ['glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_WRAP_S,
                (name === 1) === first ? GL.REPEAT : GL.CLAMP],
        ])),
    'the buffers written': first=>[1, 2].flatMap(name=>
        /** @type {[string, ...number[]][]} */ ([
            ['glBindBufferARB', GL.ARRAY_BUFFER, name],
            ['glBufferDataARB', GL.ARRAY_BUFFER, (name === 1) === first ? 64 : 32, DATA[0],
                GL.STATIC_DRAW],
        ])),
    'the textures of the units and the programs bound': first=>[
        ['glActiveTextureARB', GL.TEXTURE0 + (first ? 1 : 0)],
        ['glBindTexture', GL.TEXTURE_2D, first ? 1 : 2],
        ['glBindTexture', GL.TEXTURE_CUBE_MAP, first ? 4 : 0],
        ['glActiveTextureARB', GL.TEXTURE0 + (first ? 0 : 1)],
        ['glBindTexture', GL.TEXTURE_2D, first ? 2 : 1],
        ['glBindProgramARB', GL.VERTEX_PROGRAM_ARB, first ? 5 : 6],
        ['glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, first ? 7 : 8],
        ['glProgramLocalParameter4fARB', GL.FRAGMENT_PROGRAM_ARB, 1, f(first ? 1 : 2), 0, 0, 0],
        ['glProgramEnvParameter4fARB', GL.VERTEX_PROGRAM_ARB, 3, 0, f(first ? 3 : 4), 0, 0],
    ],
    [UNKEPT]: first=>[
        ['glBindBufferARB', GL.PIXEL_UNPACK_BUFFER, first ? 1 : 2],
        ['glBindBufferARB', GL.PIXEL_PACK_BUFFER, first ? 0 : 2],
        ...[GL.INDEX_ARRAY, GL.EDGE_FLAG_ARRAY, GL.FOG_COORDINATE_ARRAY, GL.SECONDARY_COLOR_ARRAY]
            .map(array=>/** @type {[string, ...number[]]} */ (
                [first ? 'glEnableClientState' : 'glDisableClientState', array])),
    ],
    'the arrays, their buffers and enables': first=>[
        ['glBindBufferARB', GL.ARRAY_BUFFER, first ? 1 : 2],
        ['glVertexPointer', first ? 2 : 3, GL.FLOAT, VERTEX_BYTES, first ? 0 : 4],
        ['glNormalPointer', GL.FLOAT, first ? 0 : VERTEX_BYTES, 8],
        ['glColorPointer', 4, GL.UNSIGNED_BYTE, VERTEX_BYTES, first ? 12 : 16],
        ['glClientActiveTextureARB', GL.TEXTURE0 + (first ? 1 : 0)],
        ['glTexCoordPointer', first ? 2 : 4, GL.FLOAT, VERTEX_BYTES, 16],
        [first ? 'glEnableClientState' : 'glDisableClientState', GL.TEXTURE_COORD_ARRAY],
        ['glVertexAttribPointerARB', 6, first ? 2 : 4, GL.UNSIGNED_BYTE, first ? 1 : 0,
            VERTEX_BYTES, 20],
        [first ? 'glEnableVertexAttribArrayARB' : 'glDisableVertexAttribArrayARB', 6],
        ['glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, first ? 0 : 1],
    ],
});
/** What `snapshot` reads of neither unit nor array. @type {[string, number[], number][]} */
const LEFT_READ = [
    ['glGetIntegerv', [GL.ACTIVE_TEXTURE], 4],
    ['glGetIntegerv', [GL.PIXEL_UNPACK_BUFFER_BINDING], 4],
    ['glGetIntegerv', [GL.PIXEL_PACK_BUFFER_BINDING], 4],
    ...[GL.INDEX_ARRAY, GL.EDGE_FLAG_ARRAY, GL.FOG_COORDINATE_ARRAY, GL.SECONDARY_COLOR_ARRAY].map(
        array=>/** @type {[string, number[], number]} */ (['glIsEnabled', [array], 0])),
    ...[0, 1].flatMap(unit=>/** @type {[string, number[], number][]} */ ([
        ['glActiveTextureARB', [GL.TEXTURE0 + unit], 0],
        ['glClientActiveTextureARB', [GL.TEXTURE0 + unit], 0],
        ['glIsEnabled', [GL.TEXTURE_2D], 0],
        ['glGetIntegerv', [GL.TEXTURE_BINDING_2D], 4],
        ['glGetIntegerv', [GL.TEXTURE_BINDING_CUBE_MAP], 4],
        ['glGetTexEnviv', [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE], 4],
        ['glGetTexGeniv', [GL.S, GL.TEXTURE_GEN_MODE], 4],
        ['glGetFloatv', [GL.TEXTURE_MATRIX], 64],
        ['glGetIntegerv', [GL.TEXTURE_COORD_ARRAY_SIZE], 4],
        ['glIsEnabled', [GL.TEXTURE_COORD_ARRAY], 0],
    ])),
    ...[1, 2].flatMap(name=>/** @type {[string, number[], number][]} */ ([
        ['glBindTexture', [GL.TEXTURE_2D, name], 0],
        ['glGetTexParameteriv', [GL.TEXTURE_2D, GL.TEXTURE_WRAP_S], 4],
        ['glBindBufferARB', [GL.ARRAY_BUFFER, name], 0],
        ['glGetBufferParameterivARB', [GL.ARRAY_BUFFER, GL.BUFFER_SIZE], 4],
    ])),
    ...[GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB].flatMap(target=>
        /** @type {[string, number[], number][]} */ ([
            ['glGetProgramivARB', [target, GL.PROGRAM_BINDING_ARB], 4],
            ['glGetProgramEnvParameterfvARB', [target, 3], 16],
            ['glGetProgramLocalParameterfvARB', [target, 1], 16],
        ])),
    ['glGetIntegerv', [GL.VERTEX_ARRAY_SIZE], 4],
    ['glGetIntegerv', [GL.VERTEX_ARRAY_BUFFER_BINDING], 4],
    ['glGetIntegerv', [GL.NORMAL_ARRAY_STRIDE], 4],
    ['glGetIntegerv', [GL.ELEMENT_ARRAY_BUFFER_BINDING], 4],
    ['glGetPointerv', [GL.COLOR_ARRAY_POINTER], 4],
    ...[GL.VERTEX_ATTRIB_ARRAY_ENABLED_ARB, GL.VERTEX_ATTRIB_ARRAY_SIZE_ARB,
        GL.VERTEX_ATTRIB_ARRAY_NORMALIZED_ARB, GL.VERTEX_ATTRIB_ARRAY_POINTER_ARB].map(query=>
        /** @type {[string, number[], number]} */ (['glGetVertexAttribivARB', [6, query], 4])),
];
for (const [what, round] of Object.entries(LEFT))
{
    test(`the engine knows ${what}, whichever calls of a run it leaves to its twin`, async()=>{
        /** @param {boolean} first @returns {Step[]} */
        const made = first=>[...round(first).map(([name, ...args])=>({ on: 0, ring: name, args })),
            { on: 0, host: 'glFlush' }];
        /** @type {Step[]} */
        const read = LEFT_READ.map(([host, args, out])=>({ on: 0, host,
            args: out ? [...args, 'out'] : args, out }));
        // A pointer the program's own library call set between is said again by the routine.
        /** @type {Step[]} */
        const between = [{ on: 0, host: 'glInterleavedArrays', args: [GL.V2F, 0, 0] }];
        /** @type {Step[]} */
        const other = [{ on: 0, ring: 'glLineWidth', args: [f(2)] },
            { on: 0, host: 'glFlush' }];
        // A round is played whole when first made and after what the host was asked: each
        // read follows one that is not, turned the other way from the last that was.
        const rounds = [...made(true), ...made(false), ...made(true)];
        const outcome = await play([...rounds, ...read, ...rounds, ...made(false), ...read,
            ...between, ...rounds, ...made(false), ...made(true), ...read,
            // Said whole, then changed by the host: a run that says nothing of it brings
            // nothing back.
            ...between, ...made(false), ...between, ...other, ...other, ...read], false, 'worker');
        assert.deepEqual(outcome.wrong, []);
        // A buffer bound where the block keeps none is a doubt each time: all but one glLineWidth.
        assert.ok(what === UNKEPT ? outcome.left === 1 : outcome.left >= 2 * round(true).length,
            `${outcome.left} calls of runs in no doubt`);
    });
}

/** @param {string} name @param {(number | string)[]} args @returns {Step} */
const inRing = (name, ...args)=>({ on: 0, ring: name, args });
/** @param {string} name @param {(number | string)[]} args @returns {Step} */
const atHost = (name, ...args)=>({ on: 0, host: name, args });
/** A texture's wrap, read by its name. @param {number} name @returns {Step[]} */
const wrapOf = name=>[atHost('glBindTexture', GL.TEXTURE_2D, name),
    { on: 0, host: 'glGetTexParameteriv', args: [GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, 'out'],
        out: 4 }];

test('a copy into the texture bound is one into it on the engine too', async()=>{
    // Texture 2, bound where each run ends, has no level: a copy into it would be an error.
    const copied = [inRing('glBindTexture', GL.TEXTURE_2D, 1),
        inRing('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 0, 0, 4, 4),
        inRing('glBindTexture', GL.TEXTURE_2D, 2), atHost('glGetError')];
    const outcome = await play([
        atHost('glBindTexture', GL.TEXTURE_2D, 1),
        atHost('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, SIDE, SIDE, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, 0),
        ...copied, ...copied, ...copied,
    ], false, 'worker');
    assert.deepEqual(outcome.wrong, []);
    assert.ok(outcome.left >= 3, 'a run in no doubt');
});

test('a run played between turns leaves its binds to no later one', async()=>{
    const seen = [2, 1, 2].flatMap(name=>[inRing('glBindTexture', GL.TEXTURE_2D, name),
        atHost('glFlush')]);
    /** @type {Step[]} */
    const steps = [...seen, inRing('glBindTexture', GL.TEXTURE_2D, 1),
        // Played before this one, which its routine has not seen.
        inRing('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP),
        atHost('glGetError'), ...wrapOf(1), ...wrapOf(2)];
    const outcome = await play(steps, false, 'worker', at=>(at === seen.length + 1 ? 1 : 0));
    assert.deepEqual(outcome.wrong, []);
    assert.equal(outcome.turned, 1, 'the bind played between turns');
});

for (const stands of [true, false])
{
    test(`a run played between turns leaves its binds out where its thread ${stands ? 'stands'
        : 'runs, and makes them'}`, async()=>{
        const bind = (/** @type {number} */ name)=>inRing('glBindTexture', GL.TEXTURE_2D, name);
        const seen = [1, 2, 1, 2].flatMap(name=>[bind(name), atHost('glFlush')]);
        const steps = [...seen, bind(1), bind(2), bind(1),
            // Played here, then a run that writes into what the one before bound.
            inRing('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP),
            atHost('glGetError'), ...wrapOf(1), ...wrapOf(2)];
        const outcome = await play(steps, false, 'worker',
            at=>(at === seen.length + 3 ? 1 : 0), { stands });
        assert.deepEqual(outcome.wrong, []);
        assert.equal(outcome.turned, 1);
        // The second time two names are seen, and the three between turns.
        assert.equal(outcome.unbound, stands ? 5 : 2);
    });
}

test('a store made smaller through another context of the group, one after the other on a thread',
    async()=>{
        const part = [inRing('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, DATA[0]),
            atHost('glFlush'), atHost('glGetError')];
        /** @param {number} size */
        const given = size=>[inRing('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            inRing('glBufferDataARB', GL.ARRAY_BUFFER, size, 0, GL.STATIC_DRAW)];
        const outcome = await play([
            { on: 1, host: 'wglMakeCurrent', args: [0, 0] },
            ...given(32), ...part, ...part,
            atHost('wglMakeCurrent', HDCS[1], 'B'), ...given(8),
            atHost('wglMakeCurrent', HDCS[0], 'A'), ...part, ...given(32), ...part,
        ], true, 'worker');
        assert.deepEqual(outcome.wrong, []);
    });

test('a store made smaller through a context that came to share it while both are current',
    async()=>{
        /** @param {number} on @param {string} ring @param {number[]} args @returns {Step} */
        const by = (on, ring, ...args)=>({ on, ring, args });
        const part = [by(1, 'glBufferSubDataARB', GL.ARRAY_BUFFER, 32, 16, DATA[1])];
        const outcome = await play([
            atHost('wglShareLists', 'A', 'B'),
            by(0, 'glBindBufferARB', GL.ARRAY_BUFFER, 1),
            by(0, 'glBufferDataARB', GL.ARRAY_BUFFER, 64, 0, GL.STATIC_DRAW), atHost('glFlush'),
            by(1, 'glBindBufferARB', GL.ARRAY_BUFFER, 1), ...part, { on: 1, host: 'glFlush' },
            ...part, { on: 1, host: 'glGetError' },
            by(0, 'glBufferDataARB', GL.ARRAY_BUFFER, 16, 0, GL.STATIC_DRAW),
            ...part, { on: 1, host: 'glGetError' },
        ], false, 'worker');
        assert.deepEqual(outcome.wrong, []);
    });

test('a call that was an error between turns is not proved by it', async()=>{
    // No glGen* gave the name: an error every time.
    const refused = inRing('glBindFramebuffer', GL.FRAMEBUFFER, 7);
    const steps = [refused, atHost('glFlush'), refused, atHost('glGetError'), refused,
        atHost('glFlush'), atHost('glGetError')];
    const outcome = await play(steps, false, 'worker', at=>(at === 1 ? 1 : 0));
    assert.deepEqual(outcome.wrong, []);
    assert.equal(outcome.turned, 1);
});

/**
 * A limit left: the arguments of the call that faulted are kept as no error's though it was
 * never made (`proofs.js`). The same call with a good pointer, if it is an error, is one of a
 * run in no doubt: said as a divergence, and none to a glGetError that leaves the ring unread.
 */
test('a routine that faults through a pointer has taken nothing of its ring', async()=>{
    const processor = machine(await createMemory({ memory: { hot: 128 << 20 } }));
    const word = (/** @type {number} */ at)=>new DataView(processor.host.readPhysical(at, 4)
        .slice().buffer).getUint32(0, true);
    // No context is current: the thread's block is one of the test's own.
    const [block, ring] = [0xd0000, 0xd8000];
    processor.host.writePhysical(TEBS[0] + TEB_GL_CONTEXT, new Uint8Array(u32(block)));
    processor.host.writePhysical(block + SHADOW.COMMANDS, new Uint8Array([...u32(ring),
        ...u32(0x8000)]));
    // A vertex array, or an elements draw is the host's.
    processor.host.writePhysical(block + GL_BLOCK.ARRAYS, new Uint8Array(u32(1)));
    /** Past the RAM the program has, and the last bytes of it before. */
    const gone = 0x1000000;
    /** A page there, one closed, and one there. */
    const hole = 0x140000;
    assert.ok(processor.host.pageAccess(hole + 0x1000, 0x1000, false));
    for (const [name, args] of /** @type {[string, number[]][]} */ ([
        ['glLoadMatrixf', [gone]], ['glLoadMatrixf', [gone - 32]],
        ['glProgramEnvParameter4fvARB', [GL.VERTEX_PROGRAM_ARB, 0, gone - 8]],
        ['glBufferDataARB', [GL.ARRAY_BUFFER, 9000, gone - 5000, GL.STATIC_DRAW]],
        ['glBufferDataARB', [GL.ARRAY_BUFFER, 9000, hole + 0x800, GL.STATIC_DRAW]],
        ['glDrawElements', [GL.TRIANGLES, 3000, GL.UNSIGNED_SHORT, gone - 5000]],
        // Two arrays, of 2 KiB each.
        ...[[gone, DATA[0]], [DATA[0], gone], [gone - 1024, DATA[0]], [DATA[0], gone - 1024],
            [DATA[0], hole + 0xc00]].map(arrays=>['glPrioritizeTextures', [512, ...arrays]])]))
    {
        const head = word(block + SHADOW.COMMAND_HEAD);
        const slice = processor.start(name, args, 0, 4000);
        assert.equal(slice.done, false, `${name} stands where it faulted`);
        assert.equal(word(block + SHADOW.COMMAND_HEAD), head, `${name} took no space`);
        processor.leave(0);
    }
    assert.deepEqual(processor.start('glLoadMatrixf', [DATA[0]], 0, WHOLE),
        { done: true, left: null }, 'a pointer that is good is copied');
});

test('a list being compiled takes every call, and leaves what is bound', async()=>{
    const bound = [1, 2].flatMap(name=>[inRing('glBindTexture', GL.TEXTURE_2D, name),
        atHost('glFlush'), inRing('glBindTexture', GL.TEXTURE_2D, name),
        atHost('glFlush')]);
    /** @type {Step} */
    const binding = { on: 0, host: 'glGetIntegerv', args: [GL.TEXTURE_BINDING_2D, 'out'],
        out: 4 };
    const outcome = await play([
        atHost('glNewList', 5, GL.COMPILE), ...bound, atHost('glEndList'), binding,
        atHost('glCallList', 5), binding,
    ], false, 'worker');
    assert.deepEqual(outcome.wrong, []);
});

for (const [what, name] of /** @type {const} */ ([['', 5], [' far past the first', 20000]]))
{
    test(`a name a run bound${what} is there for the contexts that share it, whoever is current`,
        async()=>{
            const bound = [inRing('glBindTexture', GL.TEXTURE_2D, name), atHost('glFlush'),
                inRing('glBindTexture', GL.TEXTURE_2D, 1)];
            const outcome = await play([
                ...bound, ...bound, ...bound,
                // The other context of the group on this thread: it finds the name, takes it
                // away and hands out others, while the first is current nowhere.
                { on: 1, host: 'wglMakeCurrent', args: [0, 0] },
                atHost('wglMakeCurrent', HDCS[1], 'B'),
                atHost('glIsTexture', name),
                { on: 0, host: 'glGenTextures', args: [6, 'out'], out: 24 },
                { on: 0, host: 'glDeleteTextures', args: [1, DATA[0]],
                    data: new Uint8Array(u32(name)) },
                atHost('wglMakeCurrent', HDCS[0], 'A'),
                ...bound, atHost('glIsTexture', name), ...bound,
            ], true, 'worker');
            assert.deepEqual(outcome.wrong, []);
            assert.ok(outcome.left >= 2, `${outcome.left} calls of runs in no doubt`);
        });
}

test('indices first drawn by a run of which the engine draws nothing are kept by both sides',
    async()=>{
        /** @param {number} first @returns {Step[]} */
        const drawn = first=>[
            { on: 0, ring: 'glDrawElements', args: [GL.TRIANGLES, KEPT_COUNT - 6,
                GL.UNSIGNED_SHORT, KEPT_INDICES[0] + first * 2] },
            { on: 0, host: 'glFlush' }];
        const outcome = await play([
            { on: 0, ring: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, 1] },
            { on: 0, ring: 'glBufferDataARB', args: [GL.ARRAY_BUFFER, VERTICES * VERTEX_BYTES,
                DATA[0], GL.STATIC_DRAW], data: vertexBytes(3) },
            { on: 0, ring: 'glVertexPointer', args: [2, GL.FLOAT, VERTEX_BYTES, 0] },
            { on: 0, ring: 'glEnableClientState', args: [GL.VERTEX_ARRAY] },
            ...drawn(0), ...[1, 2, 3, 4, 5, 6].flatMap(()=>drawn(6)),
        ], false, 'worker');
        assert.deepEqual(outcome.wrong, []);
        assert.equal(outcome.left, 6, 'every draw but the first left to the twin');
        // Watched at the first look, its copy handed over once, and kept from then on.
        assert.ok(outcome.named.handed === 1 && outcome.named.kept >= 3,
            JSON.stringify(outcome.named));
    });

/**
 * One context on its own, for what goes wrong with no ring and no second
 * thread in it: the calls made through the exports, answering what a call
 * threw.
 *
 * @param {Mode} mode
 */
const alone = mode=>{
    const processor = machine();
    const { direct, calling } = pair(processor, mode);
    calling.thread = 0;
    /** @param {string} name @param {number[]} args @returns {unknown} */
    const gl = (name, ...args)=>{
        try
        {
            return direct.table[name].handler(args.map(arg=>arg >>> 0));
        }
        catch (e){
            return `${name} threw: ${e instanceof Error ? e.message : e}`;
        }
    };
    assert.equal(gl('wglSetPixelFormat', HDCS[0], FORMAT, 0), 1);
    assert.equal(gl('wglMakeCurrent', HDCS[0], /** @type {number} */ (gl('wglCreateContext',
        HDCS[0]))), 1);
    return { gl, host: processor.host };
};

const FEW = 'a fan between glBegin and glEnd with too few vertices for a triangle draws nothing '
    + 'on a device';
test(FEW, ()=>{
    const { gl } = alone('device');
    gl('glBegin', GL.TRIANGLE_FAN);
    gl('glVertex2f', f(0.5), f(-0.5));
    assert.equal(gl('glEnd'), 0);
    assert.equal(gl('glGetError'), GL.NO_ERROR);
});

const PAST = 'a draw that reads past the end of a buffer object is an answer, not a call '
    + 'that throws';
test(PAST, ()=>{
    /** @type {unknown[]} */
    const answers = [];
    for (const mode of /** @type {Mode[]} */ (['processor', 'device']))
    {
        const { gl, host } = alone(mode);
        host.writePhysical(DATA[0], new Uint8Array(new Float32Array([0, 0, 1]).buffer));
        gl('glBindBufferARB', GL.ARRAY_BUFFER, 1);
        gl('glBufferDataARB', GL.ARRAY_BUFFER, 12, DATA[0], GL.STATIC_DRAW);
        gl('glEnableClientState', GL.VERTEX_ARRAY);
        gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
        // Vertices past the store's end, then indices past it.
        answers.push(gl('glDrawArrays', GL.TRIANGLES, 0, 3));
        gl('glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, 2);
        gl('glBufferDataARB', GL.ELEMENT_ARRAY_BUFFER, 4, DATA[0], GL.STATIC_DRAW);
        answers.push(gl('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0));
    }
    assert.deepEqual(answers, [0, 0, 0, 0]);
});

test('parameters written again are left out of the ring, and the worker that draws has them all',
    async()=>{
        let left = 0;
        let turned = 0;
        for (let seed = 0; seed < 12; seed++)
        {
            const next = random(seed);
            const pick = (/** @type {any[]} */ of)=>of[next.below(of.length)];
            const target = GL.VERTEX_PROGRAM_ARB;
            /** @type {Step[]} */
            const steps = [atHost('wglShareLists', 'A', 'B')];
            for (let k = 0; k < 160; k++)
            {
                const on = next.below(5) === 0 ? 1 : 0;
                const kind = pick(['Env', 'Local']);
                const at = pick([0, 1]);
                const values = pick([[1, 2, 3, 4], [1, 2, 3, 5]]);
                steps.push(...pick([
                    ...new Array(8).fill([{ on, ring: `glProgram${kind}Parameter4fvARB`,
                        args: [target, at, DATA[on]], data: new Uint8Array(values.flatMap(
                            (/** @type {number} */ value)=>u32(f(value)))) }]),
                    [{ on, ring: 'glBindProgramARB', args: [target, pick([1, 2])] }],
                    [{ on, host: `glProgram${kind}Parameter4dvARB`, args: [target, at, DATA[on]],
                        data: new Uint8Array(new Float64Array(values).buffer) }],
                    [{ on, host: `glGetProgram${kind}ParameterfvARB`, args: [target, at, 'out'],
                        out: 16 }],
                    [{ on, host: 'glFlush', args: [] }]]));
            }
            steps.push(...[0, 1].flatMap(on=>[0, 1].flatMap(at=>['Env', 'Local'].map(kind=>({
                on, host: `glGetProgram${kind}ParameterfvARB`, args: [target, at, 'out'],
                out: 16 })))));
            const outcome = await play(steps, false, 'worker', ()=>(next.below(6) === 0 ? 1 : 0));
            assert.deepEqual(outcome.wrong, [], `seed ${seed}`);
            left += outcome.repeats.left;
            turned += outcome.turned;
        }
        assert.ok(left > 100, `${left} writes left out`);
        assert.ok(turned > 100, `${turned} runs played between turns`);
    });
