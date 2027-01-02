/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a warm frame asks of the GPU, by the core in Rust and by the renderer in JavaScript, over
 * the same seeded streams (`tools/bench/d3d9-ring-draws.mjs --asks`). A pass cut, a buffer copied
 * for a write no draw reads or a group made anew each frame cost the GPU's time and are in no
 * picture, so the pictures' gates pass over them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const BENCH = fileURLToPath(new URL('../../../../../../tools/bench/d3d9-ring-draws.mjs',
    import.meta.url));

/** The streams, and the most ways of changing a bind group a draw adds to JavaScript's: a fixed
 * draw's texture is in a group of its own here, and there in the one its constants are in; and a
 * call made at once is a run of its own, whose first draw has its constants sent again. */
const STREAMS = /** @type {const} */ ([
    [['--stream', 'mixed'], 1 / 5],
    [['--stream', 'states'], 0],
    [['--stream', 'still'], 0],
    [['--stream', 'appended'], 0],
    [['--stream', 'mixed', '--cases', '40'], 1 / 3],
    [['--stream', 'mixed', '--makes', '40'], 1 / 2],
]);
const DRAWS = 300;
/** What may be no more than JavaScript's. Its texels go by a staging buffer of each upload. */
const NO_MORE = ['beginRenderPass', 'submit', 'writeBuffer', 'bytes written', 'createBuffer',
    'createTexture', 'createBindGroup', 'createRenderPipeline', 'copyBufferToBuffer',
    'copyBufferToTexture', 'copyTextureToTexture', 'writeTexture'];
/** Set anew where the order of a frame's lists and buffers falls otherwise: a draw in a hundred. */
const SETS = ['setVertexBuffer', 'setIndexBuffer', 'setPipeline'];

const run = promisify(execFile);
const LOAD = fileURLToPath(new URL('../../../../../../tools/bench/d3d9-level-load.mjs',
    import.meta.url));
/** @param {readonly string[]} stream @returns {Promise<Map<string, number>>} */
const askedBy = async(...stream)=>{
    const { stdout } = await run(process.execPath, [BENCH, '--asks', '--draws', String(DRAWS),
        '--frames', '20', '--warm', '14', ...stream]);
    assert.match(stdout, /gpu errors 0\n/);
    return new Map([...stdout.matchAll(/^ {2}(.+): (\d+)$/gm)]
        .map(([, name, count])=>[name, Number(count)]));
};

for (const [stream, groups] of STREAMS)
{
    test(`the Rust core asks the GPU for no more than JavaScript: ${stream.join(' ')}`, async()=>{
        const [script, rust] = await Promise.all([askedBy(...stream),
            askedBy(...stream, '--rust')]);
        const of = (/** @type {Map<string, number>} */ asked, /** @type {string} */ name)=>
            asked.get(name) ?? 0;
        assert.ok(of(script, 'drawIndexed') >= DRAWS, 'the frame was drawn');
        for (const name of ['drawIndexed', 'draw'])
        {
            assert.equal(of(rust, name), of(script, name), `${name}: every draw is made`);
        }
        for (const name of NO_MORE)
        {
            // JavaScript writes each piece of a buffer alone and copies it there, the core from the
            // first to the last of them at once, in fewer writes: a twelfth more bytes at the most.
            const most = of(script, name) * (name === 'bytes written' ? 13 / 12 : 1);
            assert.ok(of(rust, name) <= most,
                `${name}: ${of(rust, name)}, by JavaScript ${of(script, name)}`);
        }
        for (const name of SETS)
        {
            assert.ok(of(rust, name) <= of(script, name) + DRAWS / 100,
                `${name}: ${of(rust, name)}, by JavaScript ${of(script, name)}`);
        }
        assert.ok(of(rust, 'setBindGroup') <= of(script, 'setBindGroup') + groups * DRAWS,
            `setBindGroup: ${of(rust, 'setBindGroup')}, by JavaScript ${
                of(script, 'setBindGroup')}`);
    });
}

/**
 * A level's textures with no room to lend them: the engine waits while they are taken. Looked for
 * among all of them by every range, 500 took fifteen times as long as JavaScript's, 2000 eighty.
 */
test('a level\'s textures are taken in no more than twice JavaScript\'s time, however many',
    async()=>{
    /** @param {readonly string[]} how */
        const worker = async(...how)=>{
            const { stdout } = await run(process.execPath, [LOAD, '--textures', '500', ...how]);
            const said = /MB unlocked, worker (\d+) ms of/.exec(stdout);
            assert.ok(said, stdout);
            return Number(said[1]);
        };
        const [script, rust] = [await worker(), await worker('--rust')];
        assert.ok(rust <= 2 * script, `Rust ${rust} ms, JavaScript ${script}`);
    });
