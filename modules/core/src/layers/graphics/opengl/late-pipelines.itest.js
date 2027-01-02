/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OpenGL in Rust with pipelines that come late against itself with pipelines made as they are asked
 * for: seeded programs of draws, states, programs, targets and writes to what they read, and what
 * each draw the GPU is given reads, one after another.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seeded } from '../gpu-programs.fixture.js';
import { gpuReads } from '../seam/frames-contract.itest.js';
import { latePipelines } from '../webgpu/late-pipelines.js';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
const { HDC, begin, side } = await import('./two-sides.fixture.js');

const [NAMES, BYTES, READ] = [0x3000, 0xc000, 0x18000];
const FRAMEBUFFER = 0x8d40;
const STEPS = 70, EDGE = 4, VERTEX_BYTES = 432;
/** @param {number} value */
const float = value=>new Uint32Array(Float32Array.of(value).buffer)[0];
/** @type {[string, number[][]][]} */
const STATES = [
    ['glBlendFunc', [[GL.ONE, GL.ZERO], [GL.SRC_ALPHA, GL.ONE], [GL.DST_COLOR, GL.ZERO]]],
    ['glDepthFunc', [[0x201], [0x203], [0x207]]], ['glDepthMask', [[0], [1]]],
    ['glColorMask', [[1, 1, 1, 1], [0, 0, 0, 0], [1, 0, 1, 0]]], ['glCullFace', [[0x404], [0x405]]],
    ['glEnable', [[GL.BLEND], [0xb71], [0xb44], [GL.TEXTURE_2D], [0xbc0]]],
    ['glDisable', [[GL.BLEND], [0xb71], [0xb44], [GL.TEXTURE_2D], [0xbc0]]],
];

/** A clear is a pass's own, or a draw with no vertices where a pass is open: where a pass had to
 * end for a late pipeline the next clear is the other. @param {string} read */
const clears = read=>read.replace(/^clear \[0,0,0,0\] texels $/, 'a clear')
    .replace(/^pipeline .* draw {4}uniforms \w+ samplers {2}texels $/, 'a clear');

/** @param {number} seed @param {((below: number) => number) | null} late  how many turns after it
 *     is asked for a pipeline comes, none for at once */
async function played(seed, late){
    /** @type {{ turns: number, come: () => void }[]} */
    const coming = [];
    /** @type {any} */
    let later = null;
    /** @type {string[]} */
    let reads = [];
    const on = await side(true, { told: true, onDevice: gpu=>{
        reads = gpuReads(gpu);
        const { device } = gpu;
        later = late && latePipelines(device, { failed: why=>assert.fail(String(why)),
            soon: asked=>{
                const made = device.createRenderPipelineAsync(asked);
                return new Promise(resolve=>coming.push({ turns: late(6),
                    come: ()=>resolve(made) }));
            } });
    } });
    const turn = async()=>{
        for (const one of coming.splice(0))
        {
            one.turns-- > 0 ? coming.push(one) : one.come();
        }
        await new Promise(done=>setImmediate(done));
    };
    const { gl } = on;
    const dice = seeded(seed);
    /** @template T @param {readonly T[]} all @returns {T} */
    const pick = all=>all[dice(all.length)];
    /** @param {number} at @param {number} count */
    const bytes = (at, count)=>
        on.write(at, Uint8Array.from({ length: count }, ()=>dice(256)));
    await begin(on);
    const programs = [0];
    for (const colour of ['gl_Color', 'vec4(.5)', 'texture2D(t, vec2(.5))'])
    {
        const program = await gl('glCreateProgram');
        for (const [stage, text] of /** @type {const} */ ([
            [GL.VERTEX_SHADER, 'void main(){ gl_Position = gl_Vertex; gl_FrontColor = gl_Color; }'],
            [GL.FRAGMENT_SHADER, `uniform sampler2D t; void main(){ gl_FragColor = ${colour}; }`]]))
        {
            const shader = await gl('glCreateShader', stage);
            on.write(BYTES, new TextEncoder().encode(`${text}\0`));
            on.write(NAMES, new Uint8Array(Uint32Array.of(BYTES).buffer));
            await gl('glShaderSource', shader, 1, NAMES, 0);
            await gl('glCompileShader', shader);
            await gl('glAttachShader', program, shader);
        }
        await gl('glLinkProgram', program);
        programs.push(program);
    }
    const texels = async()=>{
        bytes(BYTES, EDGE * EDGE * 4);
        await gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, EDGE, EDGE, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, BYTES);
    };
    for (const name of [1, 2, 3])
    {
        await gl('glBindTexture', GL.TEXTURE_2D, name);
        await gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        await texels();
    }
    for (const name of [1, 2])
    {
        bytes(BYTES, VERTEX_BYTES);
        await gl('glBindBuffer', GL.ARRAY_BUFFER, name);
        await gl('glBufferData', GL.ARRAY_BUFFER, VERTEX_BYTES, BYTES, GL.STATIC_DRAW);
    }
    await gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
    await gl('glEnableClientState', GL.VERTEX_ARRAY);
    await gl('glGenFramebuffers', 1, NAMES);
    await gl('glBindFramebuffer', FRAMEBUFFER, 1);
    await gl('glFramebufferTexture2D', FRAMEBUFFER, 0x8ce0, GL.TEXTURE_2D, 3, 0);
    await gl('glBindFramebuffer', FRAMEBUFFER, 0);
    const draw = ()=>gl('glDrawArrays', GL.TRIANGLES, 3 * dice(4), 3 * (1 + dice(3)));
    /** What the program was answered. @type {Promise<any>[]} */
    const answers = [];
    /** @type {(() => Promise<any>)[]} */
    const steps = [draw, draw, draw, draw,
        ()=>{
            const [name, values] = pick(STATES);
            return gl(name, ...pick(values));
        },
        ()=>{
            const [name, values] = pick(STATES);
            return gl(name, ...pick(values));
        },
        ()=>gl('glUseProgram', pick(programs)),
        ()=>gl('glBindTexture', GL.TEXTURE_2D, 1 + dice(2)),
        texels,
        async()=>{
            bytes(BYTES, 36);
            await gl('glBufferSubData', GL.ARRAY_BUFFER, 36 * dice(12), 36, BYTES);
        },
        async()=>{
            await gl('glBindBuffer', GL.ARRAY_BUFFER, 1 + dice(2));
            await gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
        },
        async()=>{
            await gl('glBegin', GL.TRIANGLES);
            for (let k = 0; k < 3; k++)
            {
                await gl('glColor3f', float(dice(4) / 4), 0, 0);
                await gl('glVertex2f', float(dice(5) / 2 - 1), float(dice(5) / 2 - 1));
            }
            await gl('glEnd');
        },
        ()=>gl('glClear', pick([0x4000, 0x100, 0x4100])),
        ()=>gl('glBindFramebuffer', FRAMEBUFFER, dice(2)),
        ()=>gl('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, dice(8), dice(8), EDGE, EDGE),
        async()=>void answers.push(gl('glReadPixels', 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, READ)),
        ()=>gl('glFlush'),
        ()=>gl('wglSwapBuffers', HDC)];
    for (let step = 0; step < STEPS; step++)
    {
        await pick(steps)();
        // Where a call waits for the device the next waits for it, and the device for its turns.
        const wait = { over: answers.length === 0 };
        void Promise.all(answers).then(()=>{
            wait.over = true;
        });
        for (let first = true; first || !wait.over; first = false)
        {
            wait.over || await Promise.race([on.settled(), turn()]);
            later && (!wait.over || seeded(seed * 1000 + step)(3) === 0) && await turn();
        }
        answers.length = 0;
    }
    await gl('wglSwapBuffers', HDC);
    await on.settled();
    while (later?.waits())
    {
        await turn();
        await on.settled();
    }
    const error = await gl('glGetError');
    const figures = later?.figures();
    on.end();
    return { reads, error, errors: on.gpu.errors, said: on.said, figures };
}

test('every draw reads the same whether its pipeline was there or came later', async()=>{
    let late = 0, kept = 0, draws = 0;
    for (let seed = 1; seed <= 80; seed++)
    {
        const plain = await played(seed, null), own = await played(seed, seeded(seed + 900));
        assert.deepEqual([own.error, own.errors, own.said],
            [plain.error, plain.errors, plain.said], `seed ${seed}`);
        assert.equal(own.reads.length, plain.reads.length, `seed ${seed}`);
        own.reads.forEach((one, at)=>assert.equal(clears(one), clears(plain.reads[at]),
            `seed ${seed}, ${at}`));
        late += own.figures?.late ?? 0;
        kept += own.figures?.kept ?? 0;
        draws += plain.reads.length;
    }
    assert.ok(late > 400 && kept > 80 && draws > 1200,
        `${late} late, ${kept} kept, ${draws} draws`);
});
