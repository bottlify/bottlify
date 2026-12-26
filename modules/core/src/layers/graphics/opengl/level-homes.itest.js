/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the levels the device holds alone (`TextureLevel` `home`): a draw samples only its
 * texture's current copy, so every level of the chain it samples is in that copy, and a read
 * answers each level as the program left it, whatever was written into it, given again,
 * drawn into on the device or moved in and out of the chain on the way. Seeded programs of
 * those calls over RGBA, DXT5 and sized RGBA8 textures, 2D, cube and 2D array (of more or
 * fewer layers), on a fake device that draws the clears and carries (`programs.fixture.js`):
 * after every step a level is read back, after every frame each level the draw samples is
 * compared with a plain model of the texture, and once the texture is gone the run's cache
 * holds no more of it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { TEX } from './formats.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { decodeS3tc } from './texture.js';
import { glPrograms } from './programs.fixture.js';
import { deviceCopy } from './device-copy.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { freshSpace, roomy, testScratch } from '../../cache/testing.fixture.js';
import { createScratches } from '../../cache/scratch.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';

const DXT5 = GL.COMPRESSED_RGBA_S3TC_DXT5_EXT;
/** The base level's side: five levels, the last three smaller than a block. */
const SIDE = 16;
/** An array texture's layers. */
const LAYERS = 2;
/** The last level a program gives, writes or draws into: past the chain where max is less. */
const TOP = 3;

/** The rooms a level's bytes are held in (`context.js`, `level-spill.js`). */
const LEVEL_ROOMS = ['gl/rgba', 'gl/blocks', 'gl/level'];

/** A small seeded generator (mulberry32). @param {number} seed */
function random(seed){
    let state = seed >>> 0;
    const next = ()=>{
        state = state + 0x6d2b79f5 >>> 0;
        let t = state;
        t = Math.imul(t ^ t >>> 15, t | 1);
        t ^= t + Math.imul(t ^ t >>> 7, t | 61);
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
    return {
        /** @param {number} n */
        below: n=>Math.floor(next() * n),
        /** @template T @param {readonly T[]} items @returns {T} */
        pick: items=>items[Math.floor(next() * items.length)],
        /** @param {number} length */
        bytes: length=>Uint8Array.from({ length }, ()=>Math.floor(next() * 256)),
    };
}

/**
 * The kinds of textures a program works on: their target, the images a level
 * is given at (a cube's faces), the layers of a level, and the forms a level
 * may take.
 */
const KINDS = {
    '2D': { target: GL.TEXTURE_2D, images: [GL.TEXTURE_2D], layers: 1,
        forms: ['rgba', 'dxt5', 'rgba8'] },
    'cube': { target: GL.TEXTURE_CUBE_MAP, layers: 1,
        images: [0, 1, 2, 3, 4, 5].map(face=>GL.TEXTURE_CUBE_MAP_POSITIVE_X + face),
        forms: ['rgba', 'dxt5'] },
    '2D array': { target: TEX.TEXTURE_2D_ARRAY, images: [TEX.TEXTURE_2D_ARRAY],
        layers: LAYERS, forms: ['rgba8'] },
};

/**
 * A level as the program left it: its size, its form (its internal format),
 * its texels by layer (a cube's faces are levels of their own) and, while it
 * is DXT5, its blocks.
 *
 * @typedef {{ width: number, height: number, form: string, texels: Uint8Array[],
 *     blocks: Uint8Array[] | null }} ModelLevel
 */

/** @param {number} width @param {number} height */
const blockBytes = (width, height)=>Math.ceil(width / 4) * Math.ceil(height / 4) * 16;

/** A GL context drawing on a fake device that draws the blit. */
export function rig(){
    const fake = createFakeDevice({ features: ['texture-compression-bc'],
        programs: glPrograms });
    const backend = createBackend({ scratches: testScratch,
        device: fake.device, queue: fake.queue, presentTo: ()=>{} });
    /** @type {string[]} */
    const losses = [];
    /** @type {(detail: string, severity?: string) => void} */
    const divergence = (detail, severity)=>{
        if (severity === 'loss')
        {
            losses.push(detail);
        }
    };
    // The context's and the renderer's rooms in the run's cache, counted.
    const rooms = createScratches(freshSpace('scratch').hold);
    /** @type {(name: string, length: number) => any} */
    const holds = (name, length)=>rooms.hold(name, length);
    const renderer = createGpuRenderer({
        backend, compressedTextures: true, divergence, holds,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        texelCache: roomy.api.owner('texels'),
    });
    const bytes = new Uint8Array(0x10000);
    /** @type {any} */
    const gl = createGlContext({ run: glRun, holds,
        memory: { guest: portOver(bytes) }, gpu: renderer, divergence });
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    gl.glPixelStorei(GL.UNPACK_ALIGNMENT, 1);
    const view = new DataView(bytes.buffer);
    [-1, -1, 0, 3, -1, 0, -1, 3, 0].forEach((value, i)=>view.setFloat32(0x1000 + i * 4, value,
        true));
    // The context's one room S3TC decodes into (`decodeInRoom`) grown to the largest level
    // a program gives, so that what the cache holds after a program is its levels' alone.
    const [warm] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, warm);
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, DXT5, 2 * SIDE, 2 * SIDE, 0,
        blockBytes(2 * SIDE, 2 * SIDE), new Uint8Array(blockBytes(2 * SIDE, 2 * SIDE)));
    gl.glGetTexImage(GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE);
    gl.glDeleteTextures([warm]);
    /** The program an array texture is sampled through. */
    let arrays = 0;
    return {
        fake, gl, losses, backend,
        /** The bytes the run's cache holds for levels now: texels, blocks, taken back. */
        heldBytes: ()=>Object.entries(rooms.figures().byName)
            .filter(([kind])=>LEVEL_ROOMS.includes(kind))
            .reduce((sum, [, held])=>sum + held.bytes, 0),
        /** A draw that samples the texture bound to `target`. @param {number} target */
        draw: target=>{
            if (target === TEX.TEXTURE_2D_ARRAY)
            {
                arrays ||= linked(gl);
                gl.glUseProgram(arrays);
                gl.glVertexAttribPointerARB(0, 3, GL.FLOAT, 0, 12, 0x1000);
                gl.glEnableVertexAttribArrayARB(0);
                gl.glDrawArrays(GL.TRIANGLES, 0, 3);
                gl.glUseProgram(0);
                return;
            }
            gl.glEnable(target);
            gl.glBegin(GL.TRIANGLES);
            gl.glTexCoord3f(0, 0, 1);
            gl.glVertex2f(-1, -1);
            gl.glTexCoord3f(1, 0, 1);
            gl.glVertex2f(1, -1);
            gl.glTexCoord3f(0, 1, 1);
            gl.glVertex2f(-1, 1);
            gl.glEnd();
            gl.glDisable(target);
        },
        frame: async()=>{
            renderer.present(gl);
            await renderer.settled();
        },
    };
}

/** @param {any} gl @returns {number} a program sampling an array texture's both layers */
function linked(gl){
    const program = gl.glCreateProgram();
    for (const [type, text] of [[GL.VERTEX_SHADER, `#version 130
in vec3 position; out vec2 uv;
void main() { uv = position.xy; gl_Position = vec4(position, 1.0); }`],
    [GL.FRAGMENT_SHADER, `#version 130
in vec2 uv; out vec4 c; uniform sampler2DArray layers;
void main() { c = texture(layers, vec3(uv, 0.0)) + texture(layers, vec3(uv, 1.0)); }`]])
    {
        const shader = gl.glCreateShader(type);
        gl.glShaderSource(shader, [text]);
        gl.glCompileShader(shader);
        gl.glAttachShader(program, shader);
    }
    gl.glLinkProgram(program);
    assert.deepEqual(gl.glGetProgramiv(program, GL.LINK_STATUS), [1]);
    return program;
}

/**
 * One seeded program over one texture of `r`'s context: its calls, after each step a level
 * read back (`glGetTexImage`, and `glGetCompressedTexImageARB` for blocks) and after each
 * frame the levels the draw samples, compared with the model. Answers the first difference,
 * a refusal of the device or a loss said, or null; the texture is deleted after, and then
 * the run's cache holds no more for the context than before.
 *
 * @param {number} seed @param {keyof typeof KINDS} kindName @param {number} steps
 * @param {ReturnType<typeof rig>} r
 * @returns {Promise<string | null>}
 */
export async function play(seed, kindName, steps, r){
    const kind = KINDS[kindName];
    const { gl } = r;
    r.fake.errors.length = 0;
    r.losses.length = 0;
    const heldBefore = r.heldBytes();
    const rand = random(seed);
    /** @type {string[]} */
    const log = [];
    let [name] = gl.glGenTextures(1);
    /** @type {Map<string, ModelLevel>} by `level:image` */
    let levels = new Map();
    let base = 0;
    let max = 2;
    const fresh = ()=>{
        gl.glBindTexture(kind.target, name);
        gl.glTexParameteri(kind.target, GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_NEAREST);
        gl.glTexParameteri(kind.target, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
        levels = new Map();
        base = 0;
        max = 2;
        gl.glTexParameteri(kind.target, GL.TEXTURE_MAX_LEVEL, max);
    };
    fresh();
    /** @param {number} level @param {number} image */
    const keyOf = (level, image)=>`${level}:${image}`;
    /** The side of `level` in a regular chain. @param {number} level */
    const sideOf = level=>Math.max(1, SIDE >> level);
    /**
     * @param {number} level @param {number} image @param {string} form @param {number} side
     * @param {number} layers
     */
    const give = (level, image, form, side, layers)=>{
        /** @type {ModelLevel} */
        const made = { width: side, height: side, form, texels: [], blocks: null };
        if (form === 'dxt5')
        {
            const blocks = rand.bytes(blockBytes(side, side));
            gl.glCompressedTexImage2DARB(image, level, DXT5, side, side, 0, blocks.length,
                blocks);
            made.blocks = [blocks];
            const texels = /** @type {Uint8Array} */ (decodeS3tc(blocks, DXT5, side, side));
            made.texels = [texels];
        }
        else
        {
            const texels = rand.bytes(side * side * 4 * layers);
            const internal = form === 'rgba8' ? GL.RGBA8 : GL.RGBA;
            if (kind.target === TEX.TEXTURE_2D_ARRAY)
            {
                gl.glTexImage3D(image, level, internal, side, side, layers, 0, GL.RGBA,
                    GL.UNSIGNED_BYTE, texels);
            }
            else
            {
                gl.glTexImage2D(image, level, internal, side, side, 0, GL.RGBA,
                    GL.UNSIGNED_BYTE, texels);
            }
            made.texels = Array.from({ length: layers }, (_, layer)=>texels.slice(
                layer * side * side * 4, (layer + 1) * side * side * 4));
        }
        const error = gl.glGetError();
        if (error === GL.NO_ERROR)
        {
            levels.set(keyOf(level, image), made);
        }
        return error;
    };
    /** A level of the model at random, with the image it is given at. */
    const someLevel = ()=>{
        const image = rand.pick(kind.images);
        const level = rand.below(TOP + 1);
        return { image, level, at: levels.get(keyOf(level, image)) };
    };
    const ops = {
        give: ()=>{
            const level = rand.below(TOP + 1);
            // Another size now and then: a chain cut, or a base of another shape.
            const side = rand.below(5) === 0 ? sideOf(level) * 2 : sideOf(level);
            const form = rand.pick(kind.forms);
            // An array's level of another layer count now and then: out of the chain.
            const layers = kind.layers > 1 && rand.below(4) === 0 ? 1 + rand.below(3)
                : kind.layers;
            const images = level === 0 || rand.below(2) === 0 ? kind.images
                : [rand.pick(kind.images)];
            for (const image of images)
            {
                give(level, image, form, side, layers);
            }
            return `give ${level} ${form} ${side}${layers === kind.layers ? '' : `x${layers}`}`;
        },
        chain: ()=>{
            const form = rand.pick(kind.forms);
            for (let level = 0; level <= TOP; level++)
            {
                for (const image of kind.images)
                {
                    give(level, image, form, sideOf(level), kind.layers);
                }
            }
            return `chain ${form}`;
        },
        sub: ()=>{
            const { image, level, at } = someLevel();
            if (!at)
            {
                return 'sub on nothing';
            }
            const width = 1 + rand.below(at.width);
            const height = 1 + rand.below(at.height);
            const x = rand.below(at.width - width + 1);
            const y = rand.below(at.height - height + 1);
            const layer = rand.below(at.texels.length);
            const texels = rand.bytes(width * height * 4);
            if (kind.target === TEX.TEXTURE_2D_ARRAY)
            {
                gl.glTexSubImage3D(image, level, x, y, layer, width, height, 1, GL.RGBA,
                    GL.UNSIGNED_BYTE, texels);
            }
            else
            {
                gl.glTexSubImage2D(image, level, x, y, width, height, GL.RGBA, GL.UNSIGNED_BYTE,
                    texels);
            }
            if (gl.glGetError() !== GL.NO_ERROR)
            {
                return `sub refused ${level}`;
            }
            at.texels[layer] = written(at.texels[layer], at.width, x, y, width, height, texels);
            // Blocks written over with texels are texels from then on.
            at.blocks = null;
            return `sub ${level} ${x},${y} ${width}x${height}:${layer}`;
        },
        blocks: ()=>{
            const { image, level, at } = someLevel();
            if (!at || at.form !== 'dxt5' || at.width < 4 || at.height < 4)
            {
                return 'blocks on nothing';
            }
            const width = 4 * (1 + rand.below(at.width / 4));
            const height = 4 * (1 + rand.below(at.height / 4));
            const x = 4 * rand.below((at.width - width) / 4 + 1);
            const y = 4 * rand.below((at.height - height) / 4 + 1);
            const blocks = rand.bytes(blockBytes(width, height));
            gl.glCompressedTexSubImage2DARB(image, level, x, y, width, height, DXT5,
                blocks.length, blocks);
            if (gl.glGetError() !== GL.NO_ERROR)
            {
                return `blocks refused ${level}`;
            }
            at.texels[0] = written(at.texels[0], at.width, x, y, width, height,
                /** @type {Uint8Array} */ (decodeS3tc(blocks, DXT5, width, height)));
            if (at.blocks)
            {
                const row = blockBytes(width, 4);
                for (let band = 0; band < height / 4; band++)
                {
                    at.blocks[0].set(blocks.subarray(band * row, (band + 1) * row),
                        blockBytes(at.width, 4) * (y / 4 + band) + x / 4 * 16);
                }
            }
            return `blocks ${level} ${x},${y} ${width}x${height}`;
        },
        base: ()=>{
            base = rand.below(3);
            gl.glTexParameteri(kind.target, GL.TEXTURE_BASE_LEVEL, base);
            return `base ${base}`;
        },
        max: ()=>{
            max = rand.below(TOP + 1);
            gl.glTexParameteri(kind.target, GL.TEXTURE_MAX_LEVEL, max);
            return `max ${max}`;
        },
        render: ()=>{
            const { image, level, at } = someLevel();
            if (!at || at.form === 'dxt5')
            {
                return 'render on nothing';
            }
            const layer = rand.below(at.texels.length);
            const colour = rand.bytes(4);
            const [fbo] = gl.glGenFramebuffers(1);
            gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
            if (kind.target === TEX.TEXTURE_2D_ARRAY)
            {
                gl.glFramebufferTextureLayer(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, name, level,
                    layer);
            }
            else
            {
                gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, image, name, level);
            }
            const complete = gl.glCheckFramebufferStatus(GL.FRAMEBUFFER)
                === GL.FRAMEBUFFER_COMPLETE;
            // A part of the level now and then: what lies around it is the level's still.
            const width = rand.below(2) === 0 ? at.width : 1 + rand.below(at.width);
            const height = width === at.width ? at.height : 1 + rand.below(at.height);
            const x = rand.below(at.width - width + 1);
            const y = rand.below(at.height - height + 1);
            if (complete)
            {
                gl.glEnable(GL.SCISSOR_TEST);
                gl.glScissor(x, y, width, height);
                gl.glClearColor(colour[0] / 255, colour[1] / 255, colour[2] / 255,
                    colour[3] / 255);
                gl.glClear(GL.COLOR_BUFFER_BIT);
                gl.glDisable(GL.SCISSOR_TEST);
                at.texels[layer] = written(at.texels[layer], at.width, x, y, width, height,
                    new Uint8Array(width * height * 4).map((_, k)=>colour[k % 4]));
            }
            gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
            gl.glDeleteFramebuffers([fbo]);
            return complete ? `render ${level}:${layer} ${x},${y} ${width}x${height}`
                : 'render incomplete';
        },
        remake: ()=>{
            gl.glDeleteTextures([name]);
            [name] = gl.glGenTextures(1);
            fresh();
            return 'remake';
        },
    };
    /** @type {(keyof typeof ops)[]} */
    const names = ['chain', 'give', 'give', 'give', 'sub', 'sub', 'blocks', 'blocks', 'base',
        'max', 'render', 'render', 'remake'];
    for (const image of kind.images)
    {
        give(0, image, kind.forms[0], SIDE, kind.layers);
    }
    /** @param {string} wrong */
    const found = wrong=>{
        gl.glDeleteTextures([name]);
        return `seed ${seed} ${kindName}: ${wrong}\n  after ${log.join('; ')}`;
    };
    for (let step = 0; step < steps; step++)
    {
        log.push(ops[rand.pick(names)]());
        assert.equal(gl.glGetError(), GL.NO_ERROR, `seed ${seed}: ${log.join('; ')}`);
        const read = await readBack();
        if (read || r.losses.length > 0)
        {
            return found(read ?? `lost ${r.losses.join('; ')}`);
        }
        if (rand.below(3) !== 0)
        {
            continue;
        }
        r.draw(kind.target);
        await r.frame();
        log.push('draw');
        const wrong = r.fake.errors.length > 0
            ? `the device refused ${r.fake.errors.join('; ')}`
            : r.losses.length > 0 ? `lost ${r.losses.join('; ')}` : compare();
        if (wrong)
        {
            return found(wrong);
        }
    }
    gl.glDeleteTextures([name]);
    r.draw(kind.target);
    await r.frame();
    const heldAfter = r.heldBytes();
    return r.fake.errors.length > 0 || r.losses.length > 0
        ? `seed ${seed} ${kindName}: ${[...r.fake.errors, ...r.losses].join('; ')}`
        : heldAfter > heldBefore ? `seed ${seed} ${kindName}: the run's cache holds `
            + `${heldAfter - heldBefore} bytes more for the context after the texture is gone`
            + `\n  after ${log.join('; ')}`
            : null;

    /**
     * A level of the model at random read back, its texels and, while it is blocks, its
     * blocks: the first difference from the model, or null.
     */
    async function readBack(){
        const { image, level, at } = someLevel();
        if (!at)
        {
            return null;
        }
        const answer = await gl.glGetTexImage(image, level, GL.RGBA, GL.UNSIGNED_BYTE);
        const error = gl.glGetError();
        const texels = answer instanceof Uint8Array ? answer : answer?.packed;
        const expected = new Uint8Array(at.texels.length * at.width * at.height * 4);
        at.texels.forEach((layer, k)=>expected.set(layer, k * layer.length));
        const differs = texels ? firstDifference(texels, expected) : 0;
        if (error !== GL.NO_ERROR || differs >= 0)
        {
            log.push(`read ${level}`);
            return `glGetTexImage of level ${level} of ${at.form} (${at.width}x${at.height}`
                + `x${at.texels.length}) answered ${texels ? `texel ${differs / 4} as `
                + `${[...texels.subarray(differs, differs + 4)]}, not `
                + `${[...expected.subarray(differs, differs + 4)]}` : `error ${error}`}`;
        }
        if (at.form !== 'dxt5' || !at.blocks)
        {
            return null;
        }
        const blocks = await gl.glGetCompressedTexImageARB(image, level);
        const blockError = gl.glGetError();
        // The limit said (docs/core/limits/graphics.md): blocks the device took decoded are
        // let go, and a read of them is refused with that loss.
        const refused = r.losses.findIndex(loss=>loss.includes('blocks were let go once'));
        if (!blocks && blockError === GL.INVALID_OPERATION && refused >= 0)
        {
            r.losses.splice(refused, 1);
            return null;
        }
        const blockDiffers = blocks ? firstDifference(blocks, at.blocks[0]) : 0;
        if (blockError !== GL.NO_ERROR || blockDiffers >= 0)
        {
            log.push(`read blocks ${level}`);
            return `glGetCompressedTexImageARB of level ${level} (${at.width}x${at.height}) `
                + `answered ${blocks ? `byte ${blockDiffers} otherwise` : `error ${blockError}`}`;
        }
        return null;
    }

    /** The first level the draw samples that the device's copy does not hold as the model. */
    function compare(){
        const top = levels.get(keyOf(base, kind.images[0]));
        if (!top || base > max)
        {
            return null;
        }
        // The chain the draw samples, or none where it is incomplete (section 8.17).
        /** @type {[number, number, ModelLevel][]} */
        const chain = [];
        for (let level = base; level <= max; level++)
        {
            const side = Math.max(1, top.width >> level - base);
            for (const [face, image] of kind.images.entries())
            {
                const at = levels.get(keyOf(level, image));
                if (!at || at.form !== top.form || at.width !== side || at.height !== side
                    || at.texels.length !== top.texels.length)
                {
                    return null;
                }
                chain.push([level, face, at]);
            }
            if (side === 1)
            {
                break;
            }
        }
        const copy = deviceCopy(r.fake, name);
        for (const [level, face, at] of chain)
        {
            for (let layer = 0; layer < at.texels.length; layer++)
            {
                const held = copy.level(level, face + layer);
                const texels = held && (copy.format === 'bc3-rgba-unorm'
                    ? decodeS3tc(held, DXT5, at.width, at.height) : held);
                const differs = texels ? firstDifference(texels, at.texels[layer]) : 0;
                if (differs >= 0)
                {
                    return `level ${level} face ${face} layer ${layer} of ${at.form} `
                        + `(${at.width}x${at.height}) is not what was given, the copy `
                        + `${copy.format}: texel ${differs / 4} holds `
                        + `${texels ? [...texels.subarray(differs, differs + 4)] : 'nothing'}, `
                        + `not ${[...at.texels[layer].subarray(differs, differs + 4)]}`;
                }
            }
        }
        return null;
    }
}

/**
 * The first texel's byte where `held` is not `expected`, or -1.
 *
 * @param {Uint8Array} held @param {Uint8Array} expected
 */
function firstDifference(held, expected){
    for (let at = 0; at < expected.length; at++)
    {
        if (held[at] !== expected[at])
        {
            return at - at % 4;
        }
    }
    return held.length < expected.length ? held.length : -1;
}

/**
 * What the device's copy of texture `name` holds at a level and layer, as RGBA.
 *
 * @param {any} fake @param {number} name @param {number} level @param {number} layer
 * @param {number} side
 */
function heldTexels(fake, name, level, layer, side){
    const copy = deviceCopy(fake, name);
    const held = copy.level(level, layer);
    return held && (copy.format === 'bc3-rgba-unorm' ? decodeS3tc(held, DXT5, side, side) : held);
}

/**
 * `texels` with a rectangle of `rect` written at x, y.
 *
 * @param {Uint8Array} texels @param {number} side @param {number} x @param {number} y
 * @param {number} width @param {number} height @param {Uint8Array} rect
 */
function written(texels, side, x, y, width, height, rect){
    const into = texels.slice();
    for (let row = 0; row < height; row++)
    {
        into.set(rect.subarray(row * width * 4, (row + 1) * width * 4), ((y + row) * side + x) * 4);
    }
    return into;
}

for (const [kindName, { target, images }] of Object.entries(KINDS)
    .filter(([, kind])=>kind.forms.includes('dxt5')))
{
    for (const write of ['texels', 'blocks'])
    {
        test(`a ${kindName} chain of blocks made RGBA by texels written into one level takes `
            + `${write} written into another afterwards`, async()=>{
            const r = rig();
            const { gl, fake } = r;
            const rand = random(7);
            const [name] = gl.glGenTextures(1);
            gl.glBindTexture(target, name);
            gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_NEAREST);
            gl.glTexParameteri(target, GL.TEXTURE_MAX_LEVEL, 1);
            /** @type {Uint8Array[]} */
            const tops = [];
            for (const image of images)
            {
                const top = rand.bytes(blockBytes(SIDE, SIDE));
                tops.push(/** @type {Uint8Array} */ (decodeS3tc(top, DXT5, SIDE, SIDE)));
                gl.glCompressedTexImage2DARB(image, 0, DXT5, SIDE, SIDE, 0, top.length, top);
                const next = rand.bytes(blockBytes(SIDE / 2, SIDE / 2));
                gl.glCompressedTexImage2DARB(image, 1, DXT5, SIDE / 2, SIDE / 2, 0,
                    next.length, next);
            }
            r.draw(target);
            await r.frame();
            // Texels into level 1: the copy is made again in RGBA, level 0 drawn into it.
            gl.glTexSubImage2D(images[0], 1, 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE,
                rand.bytes(16));
            r.draw(target);
            await r.frame();
            assert.equal(deviceCopy(fake, name).format, 'rgba8unorm');
            // Into level 0, whose blocks lie in the copy of blocks.
            const face = images.length - 1;
            const rect = write === 'texels' ? rand.bytes(4 * 4 * 4) : rand.bytes(16);
            if (write === 'texels')
            {
                gl.glTexSubImage2D(images[face], 0, 4, 8, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE, rect);
            }
            else
            {
                gl.glCompressedTexSubImage2DARB(images[face], 0, 4, 8, 4, 4, DXT5, 16, rect);
            }
            r.draw(target);
            await r.frame();
            assert.deepEqual(heldTexels(fake, name, 0, face, SIDE), written(tops[face], SIDE,
                4, 8, 4, 4, write === 'texels' ? rect
                    : /** @type {Uint8Array} */ (decodeS3tc(rect, DXT5, 4, 4))));
            assert.deepEqual(r.losses, []);
            assert.deepEqual(fake.errors, []);
        });
    }
}

test('a level of a 2D array drawn into on the device is in the copy made again when its '
    + 'chain grows, with a box written into it afterwards', async()=>{
    const r = rig();
    const { gl, fake } = r;
    const rand = random(11);
    const [name] = gl.glGenTextures(1);
    const target = TEX.TEXTURE_2D_ARRAY;
    gl.glBindTexture(target, name);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_NEAREST);
    gl.glTexParameteri(target, GL.TEXTURE_MAX_LEVEL, 1);
    gl.glTexImage3D(target, 0, GL.RGBA8, SIDE, SIDE, LAYERS, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        rand.bytes(SIDE * SIDE * 4 * LAYERS));
    const [fbo] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
    gl.glFramebufferTextureLayer(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, name, 0, 1);
    gl.glClearColor(1, 0, 1, 1);
    gl.glClear(GL.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
    r.draw(target);
    await r.frame();
    // Level 1 given: the copy is made again with two levels.
    gl.glTexImage3D(target, 1, GL.RGBA8, SIDE / 2, SIDE / 2, LAYERS, 0, GL.RGBA,
        GL.UNSIGNED_BYTE, rand.bytes(SIDE * SIDE * LAYERS));
    const box = rand.bytes(2 * 2 * 4);
    gl.glTexSubImage3D(target, 0, 3, 4, 1, 2, 2, 1, GL.RGBA, GL.UNSIGNED_BYTE, box);
    r.draw(target);
    await r.frame();
    assert.equal(deviceCopy(fake, name).levels, 2);
    const cleared = new Uint8Array(SIDE * SIDE * 4).fill(255);
    for (let at = 1; at < cleared.length; at += 4)
    {
        cleared[at] = 0;
    }
    assert.deepEqual(heldTexels(fake, name, 0, 1, SIDE), written(cleared, SIDE, 3, 4, 2, 2, box));
    assert.deepEqual(r.losses, []);
    assert.deepEqual(fake.errors, []);
});

test('a level of a 2D array past its chain drawn into twice, with a box written between the '
    + 'draws, keeps the second draw over the box when its chain grows to take it', async()=>{
    const r = rig();
    const { gl, fake } = r;
    const rand = random(12);
    const [name] = gl.glGenTextures(1);
    const target = TEX.TEXTURE_2D_ARRAY;
    gl.glBindTexture(target, name);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_NEAREST);
    gl.glTexParameteri(target, GL.TEXTURE_MAX_LEVEL, 2);
    /** @param {number} level @param {number} side */
    const give = (level, side)=>gl.glTexImage3D(target, level, GL.RGBA8, side, side, LAYERS, 0,
        GL.RGBA, GL.UNSIGNED_BYTE, rand.bytes(side * side * 4 * LAYERS));
    // Level 1 of the wrong size cuts the chain: level 2 is past it.
    give(0, SIDE);
    give(1, SIDE);
    give(2, SIDE / 4);
    r.draw(target);
    await r.frame();
    const [fbo] = gl.glGenFramebuffers(1);
    /** @param {number} layer @param {number} red */
    const clear = (layer, red)=>{
        gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
        gl.glFramebufferTextureLayer(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, name, 2, layer);
        gl.glClearColor(red, 0, 1, 1);
        gl.glClear(GL.COLOR_BUFFER_BIT);
        gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
    };
    clear(0, 0);
    gl.glTexSubImage3D(target, 2, 0, 2, 1, 2, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, rand.bytes(8));
    clear(1, 1);
    give(1, SIDE / 2);
    r.draw(target);
    await r.frame();
    assert.equal(deviceCopy(fake, name).levels, 3);
    const side = SIDE / 4;
    assert.deepEqual(heldTexels(fake, name, 2, 1, side),
        new Uint8Array(side * side * 4).fill(255).map((_, at)=>at % 4 === 1 ? 0 : 255));
    assert.deepEqual(r.losses, []);
    assert.deepEqual(fake.errors, []);
});

/**
 * A clear of a rectangle of a texture's level and layer through a framebuffer.
 *
 * @param {any} gl @param {number} name @param {number} level
 * @param {number | null} layer  an array's, null for a 2D texture
 * @param {number[]} colour  RGBA bytes @param {number[] | null} rect  x, y, width, height
 */
function clearInto(gl, name, level, layer, colour, rect){
    const [fbo] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
    if (layer === null)
    {
        gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, name, level);
    }
    else
    {
        gl.glFramebufferTextureLayer(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, name, level, layer);
    }
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_COMPLETE);
    if (rect)
    {
        gl.glEnable(GL.SCISSOR_TEST);
        gl.glScissor(...rect);
    }
    gl.glClearColor(...colour.map(value=>value / 255));
    gl.glClear(GL.COLOR_BUFFER_BIT);
    gl.glDisable(GL.SCISSOR_TEST);
    gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
    gl.glDeleteFramebuffers([fbo]);
}

/** @param {number} width @param {number} height @param {number[]} colour */
const filled = (width, height, colour)=>new Uint8Array(width * height * 4)
    .map((_, at)=>colour[at % 4]);

test('a level drawn into past its chain, taken into the chain and drawn into there, then '
    + 'past its chain again, is drawn over as the chain left it', async()=>{
    const r = rig();
    const { gl, fake } = r;
    const [name] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, name);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_NEAREST);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAX_LEVEL, 1);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, SIDE, SIDE, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(SIDE * SIDE * 4));
    // Level 1 of level 0's size: past the chain of base 0, the top of base 1.
    gl.glTexImage2D(GL.TEXTURE_2D, 1, GL.RGBA, SIDE, SIDE, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(SIDE * SIDE * 4));
    const [a, b, c] = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]];
    clearInto(gl, name, 1, null, a, null);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_BASE_LEVEL, 1);
    r.draw(GL.TEXTURE_2D);
    clearInto(gl, name, 1, null, b, null);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_BASE_LEVEL, 0);
    r.draw(GL.TEXTURE_2D);
    clearInto(gl, name, 1, null, c, [2, 3, 4, 5]);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_BASE_LEVEL, 1);
    r.draw(GL.TEXTURE_2D);
    await r.frame();
    assert.deepEqual(heldTexels(fake, name, 1, 0, SIDE),
        written(filled(SIDE, SIDE, b), SIDE, 2, 3, 4, 5, filled(4, 5, c)));
    assert.deepEqual(r.losses, []);
    assert.deepEqual(fake.errors, []);
});

for (const form of ['texels', 'blocks'])
{
    test(`a level cut from its chain answers a read with the ${form} written into it since`,
        async()=>{
            const r = rig();
            const { gl, fake } = r;
            const rand = random(13);
            const [name] = gl.glGenTextures(1);
            gl.glBindTexture(GL.TEXTURE_2D, name);
            gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_NEAREST);
            gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAX_LEVEL, 1);
            /** @type {Uint8Array} */
            let level1 = new Uint8Array(0);
            for (const level of [0, 1])
            {
                const side = SIDE >> level;
                if (form === 'blocks')
                {
                    const blocks = rand.bytes(blockBytes(side, side));
                    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, level, DXT5, side, side, 0,
                        blocks.length, blocks);
                    level1 = blocks;
                }
                else
                {
                    level1 = rand.bytes(side * side * 4);
                    gl.glTexImage2D(GL.TEXTURE_2D, level, GL.RGBA, side, side, 0, GL.RGBA,
                        GL.UNSIGNED_BYTE, level1);
                }
            }
            r.draw(GL.TEXTURE_2D);
            await r.frame();
            // Cut from the chain: level 0 given again twice the size, the copy is made
            // again in its shape, of which level 1 is no level.
            gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 2 * SIDE, 2 * SIDE, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, rand.bytes(4 * SIDE * SIDE * 4));
            r.draw(GL.TEXTURE_2D);
            await r.frame();
            const side = SIDE / 2;
            const write = form === 'blocks' ? rand.bytes(16) : rand.bytes(4 * 4 * 4);
            if (form === 'blocks')
            {
                gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, 1, 4, 4, 4, 4, DXT5, 16, write);
            }
            else
            {
                gl.glTexSubImage2D(GL.TEXTURE_2D, 1, 4, 4, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE,
                    write);
            }
            r.draw(GL.TEXTURE_2D);
            await r.frame();
            const texels = form === 'blocks'
                ? /** @type {Uint8Array} */ (decodeS3tc(level1, DXT5, side, side)) : level1;
            const expected = written(texels, side, 4, 4, 4, 4, form === 'blocks'
                ? /** @type {Uint8Array} */ (decodeS3tc(write, DXT5, 4, 4)) : write);
            const read = await gl.glGetTexImage(GL.TEXTURE_2D, 1, GL.RGBA, GL.UNSIGNED_BYTE);
            assert.deepEqual(read, expected);
            if (form === 'blocks')
            {
                const blocks = level1.slice();
                blocks.set(write, 3 * 16);
                assert.deepEqual(await gl.glGetCompressedTexImageARB(GL.TEXTURE_2D, 1), blocks);
            }
            assert.deepEqual(r.losses, []);
            assert.deepEqual(fake.errors, []);
        });
}

test('blocks made texels by a write before their upload let go of their room in the run\'s '
    + 'cache', async()=>{
    const r = rig();
    const { gl } = r;
    const before = r.heldBytes();
    const [name] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, name);
    for (let round = 0; round < 4; round++)
    {
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, DXT5, SIDE, SIDE, 0,
            blockBytes(SIDE, SIDE), new Uint8Array(blockBytes(SIDE, SIDE)));
        gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE,
            new Uint8Array(64));
    }
    gl.glDeleteTextures([name]);
    r.draw(GL.TEXTURE_2D);
    await r.frame();
    assert.equal(r.heldBytes(), before);
    assert.deepEqual(r.losses, []);
});

test('a layer of an array level of more layers than its chain\'s is drawn into a surface of '
    + 'its own, and read back', async()=>{
    const r = rig();
    const { gl, fake } = r;
    const rand = random(14);
    const [name] = gl.glGenTextures(1);
    const target = TEX.TEXTURE_2D_ARRAY;
    gl.glBindTexture(target, name);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_NEAREST);
    gl.glTexParameteri(target, GL.TEXTURE_BASE_LEVEL, 1);
    const zero = rand.bytes(SIDE * SIDE * 4 * 3);
    gl.glTexImage3D(target, 0, GL.RGBA8, SIDE, SIDE, 3, 0, GL.RGBA, GL.UNSIGNED_BYTE, zero);
    gl.glTexImage3D(target, 1, GL.RGBA8, SIDE / 2, SIDE / 2, LAYERS, 0, GL.RGBA,
        GL.UNSIGNED_BYTE, rand.bytes(SIDE * SIDE * LAYERS));
    r.draw(target);
    const colour = [9, 8, 7, 6];
    clearInto(gl, name, 0, 2, colour, null);
    r.draw(target);
    await r.frame();
    assert.deepEqual(fake.errors, []);
    const read = await gl.glGetTexImage(target, 0, GL.RGBA, GL.UNSIGNED_BYTE);
    const expected = zero.slice();
    expected.set(filled(SIDE, SIDE, colour), 2 * SIDE * SIDE * 4);
    assert.deepEqual(read?.packed, expected);
    assert.deepEqual(r.losses, []);
});

const SEEDS = Number(process.env.LEVEL_HOMES_SEEDS ?? 200);

for (const kindName of /** @type {(keyof typeof KINDS)[]} */ (Object.keys(KINDS)))
{
    test(`every level a draw samples of a ${kindName} texture is in its current copy as the `
        + `program left it, over ${SEEDS} seeded programs`, async()=>{
        /** @type {string[]} */
        const wrong = [];
        const r = rig();
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const found = await play(seed, kindName, 40, r).catch(error=>
                `seed ${seed} ${kindName}: threw ${error?.message ?? error}`);
            if (found)
            {
                wrong.push(found);
            }
        }
        assert.deepEqual(wrong, []);
    });
}

for (const redefine of [false, true])
{
    test(redefine ? 'half floats cleared after RGB16F becomes RGBA16F reach the sampled copy'
        : 'half floats survive a legacy mip becoming the base', async()=>{
        const r = rig();
        const { gl, fake } = r;
        const target = GL.TEXTURE_2D;
        const [name] = gl.glGenTextures(1);
        gl.glBindTexture(target, name);
        gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        if (redefine)
        {
            gl.glTexImage2D(target, 0, TEX.RGB16F, 2, 2, 0, GL.RGBA, GL.HALF_FLOAT,
                new Uint8Array(32));
            r.draw(target);
            await r.frame();
            assert.equal(deviceCopy(fake, name).format, 'rgba16float');
        }
        gl.glTexImage2D(target, 0, TEX.RGBA16F, 2, 2, 0, GL.RGBA, GL.HALF_FLOAT,
            new Uint8Array(32));
        // 0.5 is exact in half precision but falls between two RGBA8 values.
        clearInto(gl, name, 0, null, [127.5, 0, 0, 255], null);
        if (!redefine)
        {
            gl.glTexImage2D(target, 1, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                new Uint8Array(4));
            gl.glTexParameteri(target, GL.TEXTURE_BASE_LEVEL, 1);
            r.draw(target);
            await r.frame();
            assert.equal(deviceCopy(fake, name).format, 'rgba8unorm');
            gl.glTexParameteri(target, GL.TEXTURE_BASE_LEVEL, 0);
        }
        r.draw(target);
        await r.frame();
        assert.deepEqual(fake.errors, []);
        assert.deepEqual(r.losses, []);
        const copy = deviceCopy(fake, name);
        assert.equal(copy.format, 'rgba16float');
        assert.deepEqual(copy.level(0, 0)?.slice(0, 2), new Uint8Array([0, 0x38]));
    });
}

for (const render of [false, true])
{
    test(`an isolated mip needs no chain on ${render ? 'clear' : 'upload'}`, async()=>{
        const r = rig();
        const { gl, fake } = r;
        const target = GL.TEXTURE_2D;
        const [name, other] = gl.glGenTextures(2);
        gl.glBindTexture(target, name);
        const pixel = new Uint8Array([7, 37, 97, 255]);
        gl.glTexImage2D(target, 6, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, pixel);
        if (render)
        {
            clearInto(gl, name, 6, null, [255, 0, 0, 255], null);
        }
        else
        {
            gl.glBindTexture(target, other);
            gl.glTexImage2D(target, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                new Uint8Array(4));
            gl.glBindTexture(target, name);
        }
        await r.frame();
        const label = `gl-texture:${name}`;
        const surfaces = fake.calls.filter(call=>call.op === 'createTexture'
            && (call.descriptor.label === label || call.descriptor.label?.startsWith(label + ':')))
            .map(({ texture })=>[texture.extent.width, texture.extent.height,
                texture.descriptor.mipLevelCount ?? 1]);
        assert.deepEqual(surfaces, render ? [[1, 1, 1]] : []);
        assert.deepEqual(await gl.glGetTexImage(target, 6, GL.RGBA, GL.UNSIGNED_BYTE),
            render ? new Uint8Array([255, 0, 0, 255]) : pixel);
        assert.deepEqual(fake.errors, []);
        assert.deepEqual(r.losses, []);
    });
}

test('a clear with the base missing reaches the sampled copy when the base returns', async()=>{
    const r = rig();
    const { gl, fake } = r;
    const target = GL.TEXTURE_2D;
    const [name] = gl.glGenTextures(1);
    gl.glBindTexture(target, name);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexImage2D(target, 0, TEX.RGBA16F, 1, 1, 0, GL.RGBA, GL.HALF_FLOAT,
        new Uint8Array(8));
    r.draw(target);
    await r.frame();
    assert.equal(deviceCopy(fake, name).format, 'rgba16float');
    gl.glTexParameteri(target, GL.TEXTURE_BASE_LEVEL, 1);
    clearInto(gl, name, 0, null, [255, 0, 0, 255], null);
    gl.glTexParameteri(target, GL.TEXTURE_BASE_LEVEL, 0);
    r.draw(target);
    await r.frame();
    assert.deepEqual(deviceCopy(fake, name).level(0, 0),
        new Uint8Array([0, 60, 0, 0, 0, 0, 0, 60]));
    assert.deepEqual(fake.errors, []);
    assert.deepEqual(r.losses, []);
});

test('a legacy image replaces a sized image in the same RGBA8 device format', async()=>{
    const r = rig();
    const { gl, fake } = r;
    const target = GL.TEXTURE_2D;
    const [name] = gl.glGenTextures(1);
    gl.glBindTexture(target, name);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    // Uncompressed input to BPTC is kept in its sized RGBA8 twin.
    gl.glTexImage2D(target, 0, TEX.COMPRESSED_RGBA_BPTC_UNORM, 1, 1, 0, GL.RGBA,
        GL.UNSIGNED_BYTE, new Uint8Array([5, 6, 7, 8]));
    r.draw(target);
    await r.frame();
    assert.equal(deviceCopy(fake, name).format, 'rgba8unorm');
    assert.deepEqual(deviceCopy(fake, name).level(0, 0), new Uint8Array([5, 6, 7, 8]));
    gl.glTexImage2D(target, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array([1, 2, 3, 4]));
    r.draw(target);
    await r.frame();
    assert.deepEqual(deviceCopy(fake, name).level(0, 0), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(fake.errors, []);
    assert.deepEqual(r.losses, []);
});

/** @typedef {import('../webgpu/contract.js').Surface} Surface */

/**
 * Check both the release request and the destruction after submission.
 * @param {import('node:test').TestContext} t
 * @param {{ createSurface: (descriptor: object) => Surface,
 *     releaseSurface: (surface: Surface) => void }} backend
 * @param {number} name
 */
function countSurfaces(t, backend, name){
    const made = t.mock.method(backend, 'createSurface');
    const freed = t.mock.method(backend, 'releaseSurface');
    const label = `gl-texture:${name}`;
    return (/** @type {number} */ total, /** @type {number} */ live)=>{
        const copies = made.mock.calls.map(call=>call.result)
            .filter(copy=>copy?.label === label || copy?.label?.startsWith(label + ':'));
        const released = freed.mock.calls.map(call=>call.arguments[0])
            .filter(copy=>copies.includes(copy));
        assert.equal(copies.length, total, 'created surfaces');
        assert.equal(copies.length - released.length, live, 'live surfaces');
        assert.equal(new Set(released).size, released.length, 'each released once');
        for (const copy of copies)
        {
            assert.ok(copy);
            assert.equal(!!copy.texture.destroyed, released.includes(copy));
        }
    };
}

for (const sized of [false, true])
{
    test(`one live surface after changing a texture's ${sized ? 'format' : 'size'} repeatedly`,
        async t=>{
            const r = rig();
            const { gl, fake } = r;
            const target = GL.TEXTURE_2D;
            const [name] = gl.glGenTextures(1);
            const count = countSurfaces(t, r.backend, name);
            gl.glBindTexture(target, name);
            gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            for (let i = 0; i < 8; i++)
            {
                const side = sized ? 2 : 1 << (i % 4);
                const format = sized ? (i % 2 ? TEX.RGBA16F : TEX.RGB16F) : GL.RGBA;
                gl.glTexImage2D(target, 0, format, side, side, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                    filled(side, side, [i, 0, 0, 255]));
                r.draw(target);
            }
            await r.frame();
            count(8, 1);
            gl.glDeleteTextures([name]);
            await r.frame();
            count(8, 0);
            assert.deepEqual(fake.errors, []);
            assert.deepEqual(r.losses, []);
        });
}

test('one live surface after a clear with no base and after carrying it back', async t=>{
    const r = rig();
    const { gl, fake } = r;
    const target = GL.TEXTURE_2D;
    const [name] = gl.glGenTextures(1);
    const count = countSurfaces(t, r.backend, name);
    gl.glBindTexture(target, name);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexImage2D(target, 0, GL.RGBA, 2, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        filled(2, 1, [1, 2, 3, 4]));
    r.draw(target);
    await r.frame();
    gl.glTexParameteri(target, GL.TEXTURE_BASE_LEVEL, 1);
    clearInto(gl, name, 0, null, [255, 0, 0, 255], [0, 0, 1, 1]);
    await r.frame();
    count(2, 1);
    gl.glTexParameteri(target, GL.TEXTURE_BASE_LEVEL, 0);
    r.draw(target);
    await r.frame();
    assert.deepEqual(deviceCopy(fake, name).level(0, 0),
        new Uint8Array([255, 0, 0, 255, 1, 2, 3, 4]));
    count(3, 1);
    gl.glDeleteTextures([name]);
    await r.frame();
    count(3, 0);
    assert.deepEqual(fake.errors, []);
    assert.deepEqual(r.losses, []);
});

test('a replaced surface stays live only until its last excluded level leaves', async t=>{
    const r = rig();
    const { gl, fake } = r;
    const target = GL.TEXTURE_2D;
    const [name] = gl.glGenTextures(1);
    const count = countSurfaces(t, r.backend, name);
    gl.glBindTexture(target, name);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    const pixel = new Uint8Array([9, 8, 7, 6]);
    gl.glTexImage2D(target, 0, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(16));
    gl.glTexImage2D(target, 1, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, pixel);
    r.draw(target);
    gl.glTexImage2D(target, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(64));
    r.draw(target);
    await r.frame();
    count(2, 2);
    assert.deepEqual(await gl.glGetTexImage(target, 1, GL.RGBA, GL.UNSIGNED_BYTE), pixel);
    gl.glTexImage2D(target, 1, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4));
    await r.frame();
    count(2, 1);
    assert.deepEqual(fake.errors, []);
    assert.deepEqual(r.losses, []);
});
