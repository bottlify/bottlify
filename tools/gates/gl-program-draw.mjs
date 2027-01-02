/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program of GLSL drawn by calls of OpenGL alone, and the numbers it leaves: the pixels of its
 * targets, and what it writes into buffers and images. The same over any OpenGL that is given: the
 * renderer on a page's GPU (`gl-values-draw.mjs`) or the system's own (`lib/system-gl.mjs`).
 */

/**
 * @typedef {{ call(name: string, ...args: any[]): any, answer(): Uint8Array }} Gl
 * @typedef {{ name: string, stages: Record<string, string>, draw?: [number, number, number] }}
 *     Program  by stage, as `STAGES` names them; `draw`: glDrawArrays' own, else a strip of four
 * @typedef {{ refused?: string, error?: number, numbers: number[] }} Drawn  `numbers`: each
 *     target's pixels from the lower left, then the buffers' words and the images' texels
 */

/** The side of a target. */
export const SIDE = 8;
const [TEXTURE_2D, TEXTURE_2D_ARRAY, FRAMEBUFFER, ARRAY_BUFFER, UNIFORM_BUFFER, STORAGE_BUFFER,
    COUNTER_BUFFER] = [0xde1, 0x8c1a, 0x8d40, 0x8892, 0x8a11, 0x90d2, 0x92c0];
const [UNSIGNED_BYTE, INT, UNSIGNED, FLOAT, RGBA] = [0x1401, 0x1404, 0x1405, 0x1406, 0x1908];
const PATCHES = 14;
/** @type {Record<string, number>} */
const STAGES = { vertex: 0x8b31, tessControl: 0x8e88, tessEvaluation: 0x8e87, geometry: 0x8dd9,
    fragment: 0x8b30, compute: 0x91b9 };
/** What every uniform and attribute is given of its type, from the first on. */
const FLOATS = [0.75, 0.25, 0.5, 1.5, 0.1, 0.2, 0.3, 0.4, 0.6, 0.7, 0.8, 0.9, 1.1, 1.2, 1.3, 1.4];
const WHOLE = [1, 2, 3, 0];
const NATURAL = [7, 2, 3, 9];
/** By a uniform's type: its call, how many, and the numbers.
 * @type {Record<number, [string, number, readonly number[]]>} */
const SET = { 0x1406: ['glUniform1fv', 1, FLOATS], 0x8b50: ['glUniform2fv', 2, FLOATS],
    0x8b51: ['glUniform3fv', 3, FLOATS], 0x8b52: ['glUniform4fv', 4, FLOATS],
    0x1404: ['glUniform1iv', 1, WHOLE], 0x8b53: ['glUniform2iv', 2, WHOLE],
    0x8b54: ['glUniform3iv', 3, WHOLE], 0x8b55: ['glUniform4iv', 4, WHOLE],
    0x8b56: ['glUniform1iv', 1, WHOLE], 0x8b57: ['glUniform2iv', 2, WHOLE],
    0x8b58: ['glUniform3iv', 3, WHOLE], 0x8b59: ['glUniform4iv', 4, WHOLE],
    0x1405: ['glUniform1uiv', 1, NATURAL], 0x8dc6: ['glUniform2uiv', 2, NATURAL],
    0x8dc7: ['glUniform3uiv', 3, NATURAL], 0x8dc8: ['glUniform4uiv', 4, NATURAL],
    0x8b5a: ['glUniformMatrix2fv', 4, FLOATS], 0x8b5b: ['glUniformMatrix3fv', 9, FLOATS],
    0x8b5c: ['glUniformMatrix4fv', 16, FLOATS], 0x8b65: ['glUniformMatrix2x3fv', 6, FLOATS],
    0x8b66: ['glUniformMatrix2x4fv', 8, FLOATS], 0x8b67: ['glUniformMatrix3x2fv', 6, FLOATS],
    0x8b68: ['glUniformMatrix3x4fv', 12, FLOATS], 0x8b69: ['glUniformMatrix4x2fv', 8, FLOATS],
    0x8b6a: ['glUniformMatrix4x3fv', 12, FLOATS] };
/** The columns of an attribute that is a matrix, by its type. @type {Record<number, number>} */
const COLUMNS = { 0x8b5a: 2, 0x8b5b: 3, 0x8b5c: 4, 0x8b65: 2, 0x8b66: 2, 0x8b67: 3, 0x8b68: 3,
    0x8b69: 4, 0x8b6a: 4 };
/** By the name a shader calls a format of an image: GL's own. @type {Record<string, number>} */
const IMAGES = { rgba32f: 0x8814, rgba16f: 0x881a, r32f: 0x822e, rgba8: 0x8058, r32i: 0x8235,
    r32ui: 0x8236, rgba32i: 0x8d82, rgba32ui: 0x8d70 };
/** The textures of every other kind a sampler reads: its kind's target, its shape (the sides of
 * level 0, how many of them halve at each level), and the units of its floats, comparisons, signed
 * and unsigned numbers, by the type a uniform of it has.
 * @type {Record<string, [number, number[], number, number[]]>} */
const KINDS = {
    '1D': [0xde0, [8], 1, [0x8b5d, 0, 0x8dc9, 0x8dd1]],
    '3D': [0x806f, [8, 8, 4], 3, [0x8b5f, 0, 0x8dcb, 0x8dd3]],
    cube: [0x8513, [8, 8], 2, [0x8b60, 0x8dc5, 0x8dcc, 0x8dd4]],
    rectangle: [0x84f5, [8, 8], 0, [0x8b63, 0x8b64, 0x8dcd, 0x8dd5]],
    '1D array': [0x8c18, [8, 4], 1, [0x8dc0, 0x8dc3, 0x8dce, 0x8dd6]],
    'cube array': [0x9009, [8, 8, 12], 2, [0x900c, 0x900d, 0x900e, 0x900f]],
    buffer: [0x8c2a, [64], 0, [0x8dc2, 0, 0x8dd0, 0x8dd8]],
    '2D': [TEXTURE_2D, [8, 8], 2, [0x8b5e, 0x8b62, 0x8dca, 0x8dd2]],
    '2D array': [TEXTURE_2D_ARRAY, [8, 8, 4], 2, [0x8dc1, 0x8dc4, 0x8dcf, 0x8dd7]] };
/** What those are kept as: format, shape and type of their texels. */
const KEPT = [[0x8814, RGBA, FLOAT], [0x8cac, 0x1902, FLOAT], [0x8d82, 0x8d99, INT],
    [0x8d70, 0x8d99, UNSIGNED]];
/** The first of their units, one each of `KEPT`. */
const KINDS_AT = 8;
/** Where images are bound from, past the textures a sampler is given. */
const IMAGE = 20;
const BLOCKS = 4;
const BLOCK_WORDS = 64;

/** @param {ArrayBufferView} of */
const bytes = of=>({ bytes: new Uint8Array(of.buffer, of.byteOffset, of.byteLength) });
const floats = (/** @type {readonly number[]} */ of)=>bytes(Float32Array.from(of));
const ints = (/** @type {readonly number[]} */ of)=>bytes(Int32Array.from(of));
/** @param {string} of */
export const text = of=>new TextEncoder().encode(`${of}\0`);

/** @param {Gl} gl */
const wordOf = gl=>new DataView(gl.answer().slice().buffer).getInt32(0, true);
/** @param {Gl} gl @param {number} [from] */
const lineOf = (gl, from = 0)=>new TextDecoder().decode(gl.answer().slice(from)).split('\0')[0];

/** The targets, the textures and the numbers every program is drawn with. @param {Gl} gl */
export async function prepare({ call }){
    await call('glGenVertexArrays', 1, { answer: 4 });
    await call('glBindVertexArray', 1);
    await call('glGenFramebuffers', 1, { answer: 4 });
    await call('glBindFramebuffer', FRAMEBUFFER, 1);
    for (let k = 0; k < BLOCKS; k++)
    {
        await call('glBindTexture', TEXTURE_2D, 1 + k);
        await call('glTexParameteri', TEXTURE_2D, 0x2801, 0x2600);
        await call('glTexImage2D', TEXTURE_2D, 0, 0x8814, SIDE, SIDE, 0, RGBA, FLOAT, 0);
        await call('glFramebufferTexture2D', FRAMEBUFFER, 0x8ce0 + k, TEXTURE_2D, 1 + k, 0);
    }
    await call('glDrawBuffers', BLOCKS, ints([0x8ce0, 0x8ce1, 0x8ce2, 0x8ce3]));
    await call('glViewport', 0, 0, SIDE, SIDE);
    await call('glBindBuffer', ARRAY_BUFFER, 1);
    await call('glBufferData', ARRAY_BUFFER, 64,
        floats([-1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, 1, 1, 0, 1]), 0x88e4);
    for (let unit = 7; unit >= 0; unit--)
    {
        await call('glActiveTexture', 0x84c0 + unit);
        await call('glBindTexture', TEXTURE_2D, 10);
        await call('glBindTexture', TEXTURE_2D_ARRAY, 11);
    }
    await call('glTexParameteri', TEXTURE_2D, 0x2801, 0x2600);
    await call('glTexParameteri', TEXTURE_2D, 0x2800, 0x2600);
    await call('glTexImage2D', TEXTURE_2D, 0, 0x8058, 4, 4, 0, RGBA, UNSIGNED_BYTE, { bytes:
        Array.from({ length: 16 }, (_, k)=>[k % 4 * 40 + 20, (k >> 2) * 50 + 10,
            k % 4 * (k >> 2) * 15 + 5, 255]).flat() });
    // Layer k is k tenths.
    await call('glTexParameteri', TEXTURE_2D_ARRAY, 0x2801, 0x2600);
    await call('glTexImage3D', TEXTURE_2D_ARRAY, 0, 0x8814, 1, 1, 4, 0, RGBA, FLOAT,
        floats([0, 1, 2, 3].flatMap(k=>[k / 10, 0, 0, 1])));
    await prepareKinds({ call });
    for (const [name, ...of] of /** @type {[string, ...number[]][]} */ ([
        ['glColor4f', 0.6, 0.4, 0.2, 0.8], ['glSecondaryColor3f', 0.1, 0.2, 0.3],
        ['glNormal3f', 0, 0.6, 0.8], ['glFogCoordf', 0.5]]))
    {
        await call(name, ...of.map(f=>({ f })));
    }
    for (let k = 0; k < 8; k++)
    {
        await call('glMultiTexCoord4f', 0x84c0 + k, ...[k / 8, 0.5, 0.25, 1].map(f=>({ f })));
    }
    await call('glClearColor', ...[0, 0, 0, 0].map(f=>({ f })));
}

/** The textures of `KINDS`, whose texels count on through their levels.
 * @param {Pick<Gl, 'call'>} gl */
async function prepareKinds({ call }){
    let name = 100;
    for (const [target, sides, halved, types] of Object.values(KINDS))
    {
        for (const [k, [inside, shape, type]] of KEPT.entries())
        {
            if (types[k] === 0)
            {
                continue;
            }
            if (k > 0 || target !== TEXTURE_2D && target !== TEXTURE_2D_ARRAY)
            {
                SET[types[k]] = ['glUniform1iv', 1, [KINDS_AT + k]];
            }
            await call('glActiveTexture', 0x84c0 + KINDS_AT + k);
            const numbers = (/** @type {number} */ count, /** @type {number} */ from)=>
                (type === FLOAT ? floats : ints)(Array.from({ length: count * (k === 1 ? 1 : 4) },
                    (_, at)=>(type === FLOAT ? ((at * 7 + from * 13) % 64 + .5) / 64
                        : at + from * 100)));
            if (target === KINDS.buffer[0])
            {
                await call('glBindBuffer', target, name);
                await call('glBufferData', target, 64 * 16, numbers(64, 0), 0x88e4);
                await call('glBindTexture', target, name);
                await call('glTexBuffer', target, inside, name++);
                continue;
            }
            await call('glBindTexture', target, name++);
            await call('glTexParameteri', target, 0x2801, halved ? 0x2700 : 0x2600);
            await call('glTexParameteri', target, 0x2800, 0x2600);
            k === 1 && await call('glTexParameteri', target, 0x884c, 0x884e);
            for (let level = 0; level < (halved ? 4 : 1); level++)
            {
                const now = sides.map((side, at)=>(at < halved ? side >> level || 1 : side));
                const count = now.reduce((all, side)=>all * side, 1);
                for (let face = 0; face < (target === KINDS.cube[0] ? 6 : 1); face++)
                {
                    await call(`glTexImage${now.length}D`, target === KINDS.cube[0] ? 0x8515 + face
                        : target, level, inside, ...now, 0, shape, type,
                    numbers(count, level * 7 + face));
                }
            }
        }
    }
    await call('glActiveTexture', 0x84c0);
}

/** The buffers as every program finds them: block k's numbers are ten times k and on. @param {Gl} gl */
async function fill({ call }){
    for (let k = 0; k < BLOCKS; k++)
    {
        const words = Array.from({ length: BLOCK_WORDS }, (_, at)=>k * 10 + at);
        for (const [target, name, as] of /** @type {const} */ ([[UNIFORM_BUFFER, 20 + k, floats],
            [STORAGE_BUFFER, 30 + k, ints]]))
        {
            await call('glBindBufferBase', target, k, name);
            await call('glBufferData', target, BLOCK_WORDS * 4, as(words), 0x88e8);
        }
    }
    await call('glBindBufferBase', COUNTER_BUFFER, 0, 40);
    await call('glBufferData', COUNTER_BUFFER, 64, ints(Array.from({ length: 16 }, (_, k)=>k + 5)),
        0x88e8);
}

/** An image a program declares, by its unit, each of 4 by 4 texels whose numbers count on.
 * @param {Gl} gl @param {string} format @param {number} unit */
async function image({ call }, format, unit){
    const whole = /i$/.test(format);
    const inside = IMAGES[format];
    const one = format.startsWith('r32');
    const shape = one ? whole ? 0x8d94 : 0x1903 : whole ? 0x8d99 : RGBA;
    const type = !whole ? FLOAT : format.endsWith('ui') ? UNSIGNED : INT;
    const numbers = Array.from({ length: one ? 16 : 64 }, (_, k)=>(whole ? k + unit : k % 16 / 16));
    await call('glActiveTexture', 0x84c0 + KINDS_AT + KEPT.length);
    await call('glBindTexture', TEXTURE_2D, IMAGE + unit);
    await call('glTexParameteri', TEXTURE_2D, 0x2801, 0x2600);
    await call('glTexImage2D', TEXTURE_2D, 0, inside, 4, 4, 0, shape, type,
        (whole ? ints : floats)(numbers));
    await call('glBindImageTexture', unit, IMAGE + unit, 0, 0, 0, 0x88ba, inside);
    await call('glActiveTexture', 0x84c0);
    return { unit, shape, type, count: numbers.length };
}

/** Every uniform but those named `kept`, which are left as their text has them.
 * @param {Gl} gl @param {number} id */
async function giveUniforms(gl, id){
    const { call } = gl;
    await call('glGetProgramiv', id, 0x8b86, { answer: 4 });
    for (let k = wordOf(gl) - 1; k >= 0; k--)
    {
        await call('glGetActiveUniform', id, k, 100, { answer: 4 }, { answer: 4, at: 4 },
            { answer: 4, at: 8 }, { answer: 100, at: 12 });
        const view = new DataView(gl.answer().slice().buffer);
        const [size, type] = [view.getInt32(4, true), view.getInt32(8, true)];
        const first = lineOf(gl, 12);
        const set = SET[type];
        const given = set && !first.startsWith('kept') ? size : 0;
        if (first.startsWith('mip'))
        {
            await call('glUniform1i', await call('glGetUniformLocation', id,
                { bytes: text(first) }), KINDS_AT);
        }
        for (let element = 0; element < given; element++)
        {
            const place = await call('glGetUniformLocation', id, { bytes: text(size > 1
                ? first.replace(/\[0\]$/, `[${element}]`) : first) });
            if (place >= 0)
            {
                const [how, count, numbers] = set;
                const values = (numbers === FLOATS ? floats : ints)(numbers.slice(0, count));
                await (how.includes('Matrix') ? call(how, place, 1, 0, values)
                    : call(how, place, 1, values));
            }
        }
    }
    await call('glGetProgramiv', id, 0x8a36, { answer: 4 });
    for (let k = wordOf(gl) - 1; k >= 0; k--)
    {
        await call('glUniformBlockBinding', id, k, k);
    }
}

/** `p` from the corners, and any other the same number at every vertex.
 * @param {Gl} gl @param {number} id @returns {Promise<number>}  where `p` is */
async function giveAttributes(gl, id){
    const { call } = gl;
    await call('glGetProgramiv', id, 0x8b89, { answer: 4 });
    for (let k = wordOf(gl) - 1; k >= 0; k--)
    {
        await call('glGetActiveAttrib', id, k, 100, { answer: 4 }, { answer: 4, at: 4 },
            { answer: 4, at: 8 }, { answer: 100, at: 12 });
        const view = new DataView(gl.answer().slice().buffer);
        const [size, type] = [view.getInt32(4, true), view.getInt32(8, true)];
        const first = await call('glGetAttribLocation', id, { bytes: text(lineOf(gl, 12)) });
        const natural = type === UNSIGNED || type >= 0x8dc6 && type <= 0x8dc8;
        const whole = type === INT || type >= 0x8b53 && type <= 0x8b55;
        const places = first < 0 ? 0 : size * (COLUMNS[type] ?? 1);
        for (let at = 0; at < places; at++)
        {
            natural ? await call('glVertexAttribI4ui', first + at, ...NATURAL)
                : whole ? await call('glVertexAttribI4i', first + at, ...WHOLE)
                    : await call('glVertexAttrib4f', first + at, ...FLOATS.slice(at, at + 4)
                        .map(f=>({ f })));
        }
    }
    const corner = await call('glGetAttribLocation', id, { bytes: text('p') });
    if (corner >= 0)
    {
        await call('glEnableVertexAttribArray', corner);
        await call('glVertexAttribPointer', corner, 4, FLOAT, 0, 0, 0);
    }
    return corner;
}

/** Programs of ARB_vertex_program and ARB_fragment_program, a stage each, the other fixed: its
 * parameters are the numbers above, moved on by one for each.
 * @param {Gl} gl @param {Record<string, string>} stages @returns {Promise<Drawn>} */
async function assembled(gl, stages){
    const { call } = gl;
    const given = /** @type {[number, string][]} */ ([[0x8620, stages.arbVertex],
        [0x8804, stages.arbFragment]]).filter(([, source])=>source);
    /** @type {Drawn} */
    const found = { numbers: [] };
    /** @type {number[]} */
    const names = [];
    for (const [target, source] of given)
    {
        const of = new TextEncoder().encode(source);
        await call('glGenProgramsARB', 1, { answer: 4 });
        names.push(wordOf(gl));
        await call('glBindProgramARB', target, wordOf(gl));
        await call('glProgramStringARB', target, 0x8875, of.length, { bytes: of });
        await call('glGetIntegerv', 0x864b, { answer: 4 });
        if (wordOf(gl) >= 0)
        {
            found.refused = `${await call('glGetString', 0x8874)} at ${wordOf(gl)}`;
            await call('glGetError');
        }
        for (let k = 0; k < 8; k++)
        {
            const at = floats([0, 1, 2, 3].map(lane=>FLOATS[(k + lane) % 16] * (k % 3 - 1 || 1)));
            await call('glProgramEnvParameter4fvARB', target, k, at);
            await call('glProgramLocalParameter4fvARB', target, k,
                floats([0, 1, 2, 3].map(lane=>FLOATS[(k * 3 + lane + 5) % 16])));
        }
        await call('glEnable', target);
    }
    if (!found.refused)
    {
        await call('glVertexAttribPointer', 0, 4, FLOAT, 0, 0, 0);
        await call('glEnableVertexAttribArray', 0);
        await call('glClear', 0x4000);
        await call('glDrawArrays', 5, 0, 4);
        found.error = await call('glGetError');
        await call('glDisableVertexAttribArray', 0);
        await call('glReadBuffer', 0x8ce0);
        await call('glReadPixels', 0, 0, SIDE, SIDE, RGBA, FLOAT, { answer: SIDE * SIDE * 16 });
        found.numbers = [...new Float32Array(gl.answer().slice().buffer)];
    }
    for (const [target] of given)
    {
        await call('glDisable', target);
        await call('glBindProgramARB', target, 0);
    }
    await call('glDeleteProgramsARB', names.length, ints(names));
    return found;
}

/** @param {Gl} gl @param {Program} program @returns {Promise<Drawn>} */
export async function drawn(gl, { stages, draw = [5, 0, 4] }){
    const { call } = gl;
    if (stages.arbVertex || stages.arbFragment)
    {
        return assembled(gl, stages);
    }
    const shaders = [];
    for (const [stage, source] of Object.entries(stages))
    {
        const shader = await call('glCreateShader', STAGES[stage]);
        await call('glShaderSource', shader, 1, { pointers: [text(source)] }, 0);
        await call('glCompileShader', shader);
        shaders.push(shader);
    }
    const id = await call('glCreateProgram');
    for (const shader of shaders)
    {
        await call('glAttachShader', id, shader);
    }
    await call('glLinkProgram', id);
    await call('glGetProgramiv', id, 0x8b82, { answer: 4 });
    /** @type {Drawn} */
    let found = { numbers: [] };
    if (wordOf(gl))
    {
        found = await numbersOf(gl, id, Object.values(stages).join('\n'), draw);
    }
    else
    {
        const logs = [];
        for (const shader of shaders)
        {
            await call('glGetShaderInfoLog', shader, 400, 0, { answer: 400 });
            logs.push(lineOf(gl));
        }
        await call('glGetProgramInfoLog', id, 400, 0, { answer: 400 });
        logs.push(lineOf(gl));
        found.refused = logs.filter(Boolean).join(' ') || 'nothing said';
    }
    await call('glUseProgram', 0);
    await call('glDeleteProgram', id);
    for (const shader of shaders)
    {
        await call('glDeleteShader', shader);
    }
    return found;
}

/** @param {Gl} gl @param {number} id @param {string} source  of every stage
 * @param {[number, number, number]} draw @returns {Promise<Drawn>} */
async function numbersOf(gl, id, source, [mode, first, count]){
    const { call } = gl;
    while (await call('glGetError'))
    {
        // What the program before left.
    }
    const writes = /\bbuffer\b/.test(source);
    const counts = source.includes('atomic_uint');
    /buffer|atomic_uint|uniform\s+\w+\s*\{/.test(source) && await fill(gl);
    const images = [];
    await call('glUseProgram', id);
    for (const [, format, name] of source
        .matchAll(/layout\((\w+)[^)]*\)[\w\s]*\b[iu]?image\w+\s+(\w+)/g))
    {
        await call('glUniform1i', await call('glGetUniformLocation', id, { bytes: text(name) }),
            images.length);
        images.push(await image(gl, format, images.length));
    }
    await giveUniforms(gl, id);
    /** @type {number[]} */
    const numbers = [];
    const taken = (/** @type {boolean} */ whole)=>{
        const at = gl.answer().slice().buffer;
        numbers.push(...whole ? new Int32Array(at) : new Float32Array(at));
    };
    if (source.includes('local_size'))
    {
        await call('glDispatchCompute', 2, 1, 1);
    }
    else
    {
        const corner = await giveAttributes(gl, id);
        mode === PATCHES && await call('glPatchParameteri', 0x8e72, count);
        await call('glClear', 0x4000);
        await call('glDrawArrays', mode, first, count);
        corner >= 0 && await call('glDisableVertexAttribArray', corner);
        const targets = /location\s*=\s*[1-9][^;]*\bout\b|gl_FragData|\bout\b[^;]*\[/.test(source)
            ? BLOCKS : 1;
        for (let k = 0; k < targets; k++)
        {
            await call('glReadBuffer', 0x8ce0 + k);
            await call('glReadPixels', 0, 0, SIDE, SIDE, RGBA, FLOAT,
                { answer: SIDE * SIDE * 16 });
            taken(false);
        }
    }
    await call('glMemoryBarrier', -1);
    for (const [target, asked] of /** @type {const} */ ([[STORAGE_BUFFER, writes],
        [COUNTER_BUFFER, counts]]))
    {
        if (asked)
        {
            await call('glBindBuffer', target, target === STORAGE_BUFFER ? 30 : 40);
            await call('glGetBufferSubData', target, 0, 64, { answer: 64 });
            taken(true);
        }
    }
    for (const { unit, shape, type, count: of } of images)
    {
        await call('glBindTexture', TEXTURE_2D, IMAGE + unit);
        await call('glGetTexImage', TEXTURE_2D, 0, shape, type, { answer: of * 4 });
        taken(type !== FLOAT);
    }
    images.length > 0 && await call('glBindTexture', TEXTURE_2D, 10);
    return { numbers, error: await call('glGetError') };
}
