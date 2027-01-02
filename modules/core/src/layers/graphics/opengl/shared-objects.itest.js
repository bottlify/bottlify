/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What wglShareLists shares besides textures and buffers: framebuffers, renderbuffers, samplers,
 * ARB programs and syncs, as Windows' drivers do (Wine's opengl32 test_sharelists). Seeded programs
 * of three contexts are answered as the JavaScript reference answers them, and what one context
 * changes the others draw with.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
// reference: what the contexts of a group are answered is what the old renderer answers.
const { HDC, VERTICES, begin, side } = await import('./two-sides.fixture.js');

const [NAMES, TEXT, OUT] = [0x3000, 0x4000, 0x5000];
const [SYNC_DONE, SIGNALLED, UNSIGNALLED, STATUS] = [0x9117, 0x9119, 0x9118, 0x9114];
const SAMPLER_BINDING = 0x8919;
const MOVE = '!!ARBvp1.0\nMOV result.position, vertex.position;\n';
/** @param {number} value */
const float = value=>new Uint32Array(Float32Array.of(value).buffer)[0];

/** @param {number} seed @returns {(n: number) => number} */
const randomOf = seed=>n=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
};

/** @param {import('./two-sides.fixture.js').Side} on */
function toolsOf(on){
    const word = (/** @type {number} */ at)=>
        new Uint32Array(Uint8Array.from(on.read(at, 4)).buffer)[0];
    const ask = async(/** @type {string} */ name, /** @type {number[]} */ ...args)=>{
        on.write(OUT, new Uint8Array(4).fill(0xee));
        await on.gl(name, ...args, OUT);
        return word(OUT);
    };
    return { ask, word,
        make: async(/** @type {string} */ kind)=>{
            await on.gl(`glGen${kind}`, 1, NAMES);
            return word(NAMES);
        },
        drop: (/** @type {string} */ kind, /** @type {number} */ name)=>{
            on.write(NAMES, new Uint8Array(Uint32Array.of(name).buffer));
            return on.gl(`glDelete${kind}`, 1, NAMES);
        },
        give: async(/** @type {string} */ text)=>{
            on.write(TEXT, new TextEncoder().encode(text));
            await on.gl('glProgramStringARB', GL.VERTEX_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
                text.length, TEXT);
        } };
}

/** Contexts that share with the first. @param {import('./two-sides.fixture.js').Side} on
 * @param {number} count */
async function sharing(on, count){
    await begin(on);
    const made = [await on.gl('wglGetCurrentContext')];
    while (made.length < count)
    {
        made.push(await on.gl('wglCreateContext', HDC));
        assert.equal(await on.gl('wglShareLists', made[0], made[made.length - 1]), 1);
    }
    return made;
}

/** What a seeded program of three contexts is answered. @param {boolean} rust
 * @param {number} seed */
async function answersOf(rust, seed){
    const on = await side(rust);
    const { gl } = on;
    const { ask, drop, give } = toolsOf(on);
    const random = randomOf(seed);
    const contexts = await sharing(on, 3);
    /** @type {any[]} */
    const answers = [];
    const name = ()=>1 + random(5);
    /** @type {[string, () => Promise<any>][]} */
    const steps = [
        ['current', ()=>gl('wglMakeCurrent', HDC, contexts[random(3)])],
        ['bind a framebuffer', ()=>gl('glBindFramebufferEXT', [GL.FRAMEBUFFER,
            GL.READ_FRAMEBUFFER, GL.DRAW_FRAMEBUFFER][random(3)], random(6))],
        ['bind a renderbuffer', ()=>gl('glBindRenderbufferEXT', GL.RENDERBUFFER, random(6))],
        ['store', ()=>gl('glRenderbufferStorageEXT', GL.RENDERBUFFER, GL.RGBA8,
            4 << random(2), 8)],
        ['attach', ()=>gl('glFramebufferRenderbufferEXT', GL.FRAMEBUFFER,
            GL.COLOR_ATTACHMENT0 + random(2), GL.RENDERBUFFER, random(6))],
        ['status', ()=>gl('glCheckFramebufferStatusEXT', GL.FRAMEBUFFER)],
        ['attached', ()=>ask('glGetFramebufferAttachmentParameterivEXT', GL.FRAMEBUFFER,
            GL.COLOR_ATTACHMENT0, GL.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME)],
        ['width', ()=>ask('glGetRenderbufferParameterivEXT', GL.RENDERBUFFER,
            GL.RENDERBUFFER_WIDTH)],
        ['is', async()=>[await gl('glIsFramebufferEXT', name()),
            await gl('glIsRenderbufferEXT', name()), await gl('glIsSampler', name()),
            await gl('glIsProgramARB', name())]],
        ['a sampler', ()=>gl('glGenSamplers', 1, OUT)],
        ['bind a sampler', ()=>gl('glBindSampler', random(2), random(6))],
        ['a sampler\'s filter', ()=>gl('glSamplerParameteri', name(), GL.TEXTURE_MAG_FILTER,
            [GL.NEAREST, GL.LINEAR][random(2)])],
        ['its filter', ()=>ask('glGetSamplerParameteriv', name(), GL.TEXTURE_MAG_FILTER)],
        ['bind a program', ()=>gl('glBindProgramARB', GL.VERTEX_PROGRAM_ARB, random(6))],
        ['a text', ()=>give(`${MOVE}MOV result.color, ${random(3)};\nEND`)],
        ['its length', ()=>ask('glGetProgramivARB', GL.VERTEX_PROGRAM_ARB,
            GL.PROGRAM_LENGTH_ARB)],
        ['a parameter', ()=>gl('glProgramLocalParameter4fARB', GL.VERTEX_PROGRAM_ARB, random(3),
            float(random(4)), 0, 0, 0)],
        ['its parameter', ()=>ask('glGetProgramLocalParameterfvARB', GL.VERTEX_PROGRAM_ARB,
            random(3))],
        // Away from every binding first: which of them lets go is for the tests below.
        ['delete', async()=>{
            const gone = name();
            const was = contexts.indexOf(await gl('wglGetCurrentContext'));
            for (const context of contexts)
            {
                await gl('wglMakeCurrent', HDC, context);
                await gl('glBindFramebufferEXT', GL.FRAMEBUFFER, 0);
                await gl('glBindRenderbufferEXT', GL.RENDERBUFFER, 0);
                await gl('glBindSampler', 0, 0);
                await gl('glBindSampler', 1, 0);
                await gl('glBindProgramARB', GL.VERTEX_PROGRAM_ARB, 0);
            }
            await gl('wglMakeCurrent', HDC, contexts[was]);
            await drop(['FramebuffersEXT', 'RenderbuffersEXT', 'Samplers',
                'ProgramsARB'][random(4)], gone);
        }],
    ];
    for (let k = 0; k < 300; k++)
    {
        const [what, does] = steps[random(steps.length)];
        const answer = await does();
        answers.push([k, what, answer, await gl('glGetError')]);
    }
    assert.deepEqual(on.said, []);
    on.end();
    return answers;
}

test('seeded programs of three contexts are answered as the reference answers', async()=>{
    for (let seed = 1; seed <= 12; seed++)
    {
        assert.deepEqual(await answersOf(true, seed), await answersOf(false, seed),
            `seed ${seed}`);
    }
});

/** The colour targets drawn into since. @param {import('./two-sides.fixture.js').Side} on */
const targets = on=>on.gpu.calls.filter((/** @type {any} */ call)=>call.op === 'beginRenderPass')
    .flatMap((/** @type {any} */ call)=>call.descriptor.colorAttachments)
    .map((/** @type {any} */ one)=>one.view.texture.descriptor.size);

test('one context draws into what another made, changed and deleted', async t=>{
    const on = await side(true, { told: true });
    t.after(()=>on.end());
    const { gl } = on;
    const { make, drop, ask } = toolsOf(on);
    const [first, second] = await sharing(on, 2);
    const drawn = async()=>{
        on.gpu.calls.length = 0;
        await gl('glClear', GL.COLOR_BUFFER_BIT);
        await gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
        await gl('glEnableClientState', GL.VERTEX_ARRAY);
        await gl('glDrawArrays', GL.TRIANGLES, 0, 3);
        await gl('glFinish');
        await on.settled();
        return [...new Set(targets(on).map((/** @type {any} */ size)=>
            [size.width ?? size[0], size.height ?? size[1]].join('x')))];
    };
    const frame = await make('FramebuffersEXT');
    const store = await make('RenderbuffersEXT');
    await gl('glBindFramebufferEXT', GL.FRAMEBUFFER, frame);
    await gl('glBindRenderbufferEXT', GL.RENDERBUFFER, store);
    await gl('glRenderbufferStorageEXT', GL.RENDERBUFFER, GL.RGBA8, 8, 8);
    await gl('glFramebufferRenderbufferEXT', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0,
        GL.RENDERBUFFER, store);
    assert.deepEqual(await drawn(), ['8x8']);
    await gl('wglMakeCurrent', HDC, second);
    assert.deepEqual(await drawn(), ['16x16'], 'its own window\'s still');
    await gl('glBindFramebufferEXT', GL.FRAMEBUFFER, frame);
    assert.deepEqual(await drawn(), ['8x8']);
    // Made anew by the first while the second has it bound.
    await gl('wglMakeCurrent', HDC, first);
    await gl('glRenderbufferStorageEXT', GL.RENDERBUFFER, GL.RGBA8, 4, 4);
    await gl('wglMakeCurrent', HDC, second);
    assert.deepEqual(await drawn(), ['4x4']);
    // Without a name, and drawn into by whoever has it yet.
    await gl('wglMakeCurrent', HDC, first);
    await drop('FramebuffersEXT', frame);
    await drop('RenderbuffersEXT', store);
    assert.equal(await gl('glIsFramebufferEXT', frame), 0);
    assert.deepEqual(await drawn(), ['16x16']);
    await gl('wglMakeCurrent', HDC, second);
    assert.equal(await gl('glIsFramebufferEXT', frame), 0);
    assert.equal(await ask('glGetIntegerv', GL.FRAMEBUFFER_BINDING), frame);
    assert.deepEqual(await drawn(), ['4x4']);
    await gl('glBindFramebufferEXT', GL.FRAMEBUFFER, 0);
    assert.deepEqual(await drawn(), ['16x16']);
    // The name is another's now, and the one who made it may go.
    assert.equal(await make('FramebuffersEXT'), frame);
    await gl('glBindFramebufferEXT', GL.FRAMEBUFFER, frame);
    await gl('wglDeleteContext', first);
    assert.equal(await gl('glIsFramebufferEXT', frame), 1);
    assert.equal(await gl('glGetError'), 0);
    assert.deepEqual(on.said, []);
});

test('a program another context gives anew is drawn with as it is now',
    async t=>{
        const on = await side(true, { told: true });
        t.after(()=>on.end());
        const { gl } = on;
        const { make, drop, give } = toolsOf(on);
        const [first, second] = await sharing(on, 2);
        const modules = ()=>on.gpu.calls.filter((/** @type {any} */ call)=>
            call.op === 'createShaderModule').length;
        const draw = async()=>{
            on.gpu.calls.length = 0;
            await gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            await gl('glFinish');
            await on.settled();
            return [modules(), on.gpu.calls.filter((/** @type {any} */ call)=>
                /^draw/.test(call.op)).length];
        };
        const program = await make('ProgramsARB');
        for (const context of [second, first])
        {
            await gl('wglMakeCurrent', HDC, context);
            await gl('glBindProgramARB', GL.VERTEX_PROGRAM_ARB, program);
            await gl('glEnable', GL.VERTEX_PROGRAM_ARB);
            await gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
            await gl('glEnableClientState', GL.VERTEX_ARRAY);
        }
        await give(`${MOVE}MOV result.color, 1;\nEND`);
        await gl('wglMakeCurrent', HDC, second);
        assert.deepEqual(await draw(), [1, 1]);
        assert.deepEqual(await draw(), [0, 1]);
        await gl('wglMakeCurrent', HDC, first);
        await give(`${MOVE}MOV result.color, 0.5;\nEND`);
        await gl('wglMakeCurrent', HDC, second);
        assert.deepEqual(await draw(), [1, 1], 'the text of now');
        await gl('wglMakeCurrent', HDC, first);
        await drop('ProgramsARB', program);
        // A name given again is another program, and the deleted one is the second's yet.
        assert.equal(await make('ProgramsARB'), program);
        await gl('wglMakeCurrent', HDC, second);
        assert.deepEqual(await draw(), [0, 1]);
        // Many more, which moves the table they are in.
        await gl('wglMakeCurrent', HDC, first);
        await gl('glGenProgramsARB', 200, NAMES);
        await gl('wglMakeCurrent', HDC, second);
        assert.deepEqual(await draw(), [0, 1]);
        assert.equal(await gl('glGetError'), 0);
        assert.deepEqual(on.said, []);
    });

test('a sampler deleted by one context is the other\'s until it lets go of it', async t=>{
    const on = await side(true);
    t.after(()=>on.end());
    const { gl } = on;
    const { make, drop, ask } = toolsOf(on);
    const [first, second] = await sharing(on, 2);
    const sampler = await make('Samplers');
    await gl('wglMakeCurrent', HDC, second);
    await gl('glBindSampler', 0, sampler);
    await gl('wglMakeCurrent', HDC, first);
    await drop('Samplers', sampler);
    assert.notEqual(await make('Samplers'), sampler, 'its place is taken yet');
    await gl('wglMakeCurrent', HDC, second);
    assert.equal(await gl('glIsSampler', sampler), 0);
    assert.equal(await ask('glGetIntegerv', SAMPLER_BINDING), sampler);
    await gl('glBindSampler', 0, 0);
    assert.equal(await make('Samplers'), sampler);
    assert.equal(await gl('glGetError'), 0);
    assert.deepEqual(on.said, []);
});

test('a fence is waited for by another context, and once its maker is gone', async t=>{
    const on = await side(true);
    t.after(()=>on.end());
    const { gl } = on;
    const { word } = toolsOf(on);
    const [first, second] = await sharing(on, 2);
    await gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
    await gl('glEnableClientState', GL.VERTEX_ARRAY);
    await gl('glDrawArrays', GL.TRIANGLES, 0, 3);
    const fence = await gl('glFenceSync', SYNC_DONE, 0);
    await gl('wglMakeCurrent', HDC, second);
    assert.equal(await gl('glIsSync', fence), 1);
    const status = async(/** @type {number} */ of)=>{
        await gl('glGetSynciv', of, STATUS, 1, 0, OUT);
        return word(OUT);
    };
    assert.ok([SIGNALLED, UNSIGNALLED].includes(await status(fence)));
    assert.ok([0x911a, 0x911c].includes(await gl('glClientWaitSync', fence, 1, 1e9, 0)));
    await on.settled();
    assert.equal(await status(fence), SIGNALLED);
    await gl('wglMakeCurrent', HDC, first);
    const last = await gl('glFenceSync', SYNC_DONE, 0);
    assert.ok(last > fence);
    await gl('wglMakeCurrent', HDC, second);
    await gl('wglDeleteContext', first);
    assert.equal(await gl('glClientWaitSync', last, 0, 1e9, 0), 0x911a);
    assert.equal(await status(last), SIGNALLED);
    assert.equal(await gl('glGetError'), 0);
    assert.deepEqual(on.said, []);
});

test('a context that made any of them cannot be given another\'s, deleted or not', async t=>{
    /** @type {[string, string][]} */
    const kinds = [['glGenFramebuffersEXT', 'glDeleteFramebuffersEXT'],
        ['glGenRenderbuffersEXT', 'glDeleteRenderbuffersEXT'],
        ['glGenSamplers', 'glDeleteSamplers'], ['glGenProgramsARB', 'glDeleteProgramsARB']];
    for (const [gen, drop] of kinds)
    {
        const on = await side(true);
        t.after(()=>on.end());
        await begin(on);
        const used = await on.gl('wglGetCurrentContext');
        const other = await on.gl('wglCreateContext', HDC);
        await on.gl(gen, 1, NAMES);
        await on.gl(drop, 1, NAMES);
        assert.equal(await on.gl('wglShareLists', other, used), 0, gen);
        assert.equal(await on.gl('wglShareLists', used, other), 1, gen);
    }
});
