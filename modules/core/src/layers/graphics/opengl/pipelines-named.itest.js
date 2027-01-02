/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A list of one run's pipelines, hashes and states with no text of a shader, given to the first run
 * of another: OpenGL in Rust makes the texts of its own, those without a program at once and each
 * other's once its program comes, and a draw finds its pipeline made.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readyPipelines } from '../webgpu/ready-pipelines.js';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
// reference: the fixture holds the old renderer for other tests, and nothing here draws by it.
const { HDC, VERTICES, begin, side } = await import('./two-sides.fixture.js');

const [NAMES, TEXT] = [0x3000, 0xc000];
const VERTEX = '!!ARBvp1.0\nMOV result.position, vertex.position;\n'
    + 'MOV result.color, program.env[3];\nEND';
const FRAGMENT = '!!ARBfp1.0\nTEMP t;\nTEX t, fragment.texcoord[0], texture[1], 2D;\n'
    + 'MUL result.color, t, fragment.color;\nEND';

/** @param {import('node:test').TestContext} t @param {Uint8Array | null} list */
async function run(t, list){
    /** @type {any} */
    let ready = null;
    const made = { pipelines: 0 };
    const on = await side(true, { onDevice: ({ device })=>{
        for (const name of ['createRenderPipeline', 'createRenderPipelineAsync'])
        {
            const make = device[name].bind(device);
            device[name] = (/** @type {any} */ asked)=>{
                made.pipelines++;
                return make(asked);
            };
        }
        ready = readyPipelines(device, { turn: async()=>{} });
    } });
    t.after(()=>on.end());
    const { gl } = on;
    void ready.begin(list, true);
    await begin(on);
    const settled = async()=>{
        for (let k = 0; k < 20; k++)
        {
            await on.settled();
        }
    };
    const text = (/** @type {string} */ words)=>
        on.write(TEXT, new TextEncoder().encode(`${words}\0`));
    await gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
    await gl('glEnableClientState', GL.VERTEX_ARRAY);
    for (const unit of [0, 1])
    {
        await gl('glActiveTexture', GL.TEXTURE0 + unit);
        await gl('glBindTexture', GL.TEXTURE_2D, unit + 1);
        await gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        await gl('glTexImage2D', GL.TEXTURE_2D, 0, unit ? GL.LUMINANCE : GL.RGB, 2, 2, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, VERTICES);
    }
    return { ready, made, settled, on, list: ()=>ready.recipes(),
        /** Programs of GLSL and of ARB's language, as a level is loaded. */
        load: async()=>{
            const program = await gl('glCreateProgram');
            for (const [stage, words] of /** @type {const} */ ([
                [GL.VERTEX_SHADER, 'void main(){ gl_Position = gl_Vertex; }'],
                [GL.FRAGMENT_SHADER, 'uniform sampler2D a, b; void main(){ gl_FragColor ='
                    + ' texture2D(a, gl_FragCoord.xy) * texture2D(b, vec2(.5)); }']]))
            {
                const shader = await gl('glCreateShader', stage);
                text(words);
                on.write(NAMES, new Uint8Array(Uint32Array.of(TEXT).buffer));
                await gl('glShaderSource', shader, 1, NAMES, 0);
                await gl('glCompileShader', shader);
                await gl('glAttachShader', program, shader);
            }
            await gl('glLinkProgram', program);
            for (const [target, words] of /** @type {const} */ ([
                [GL.VERTEX_PROGRAM_ARB, VERTEX], [GL.FRAGMENT_PROGRAM_ARB, FRAGMENT]]))
            {
                await gl('glBindProgramARB', target, 7);
                text(words);
                await gl('glProgramStringARB', target, GL.PROGRAM_FORMAT_ASCII_ARB, words.length,
                    TEXT);
            }
            return program;
        },
        /** @param {number} program */
        draw: async program=>{
            const draws = ()=>gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            // The fixed stages: two units, one of them combined, fog, a light, a depth compared.
            await gl('glEnable', GL.TEXTURE_2D);
            await draws();
            await gl('glTexEnvi', GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.COMBINE);
            await gl('glEnable', GL.FOG);
            await gl('glEnable', GL.LIGHTING);
            await gl('glEnable', GL.LIGHT0);
            await gl('glEnable', GL.ALPHA_TEST);
            await draws();
            await gl('glDisable', GL.LIGHTING);
            await gl('glEnable', GL.VERTEX_PROGRAM_ARB);
            await draws();
            await gl('glEnable', GL.FRAGMENT_PROGRAM_ARB);
            await draws();
            await gl('glUseProgram', program);
            text('b');
            await gl('glUniform1i', await gl('glGetUniformLocation', program, TEXT), 1);
            await draws();
            await gl('wglSwapBuffers', HDC);
            await on.settled();
        } };
}

test('a first run given another\'s list finds each pipeline made', async t=>{
    const first = await run(t, null);
    await first.draw(await first.load());
    const list = first.list();
    const words = new TextDecoder().decode(list);
    assert.doesNotMatch(words, /fn |gl_|ARBvp/, 'no text of a shader is in it');
    assert.equal(JSON.parse(words).pipelines.length, 5);

    const second = await run(t, list);
    await second.settled();
    assert.equal(second.made.pipelines, 2, 'those of no program are made as the run begins');
    const program = await second.load();
    await second.settled();
    assert.equal(second.made.pipelines, 5, 'the others as their programs come');
    await second.draw(program);
    const { asked, ready } = second.ready.figures();
    assert.deepEqual([asked, ready, second.made.pipelines], [5, 5, 5]);
    assert.deepEqual(second.on.said, []);
});
