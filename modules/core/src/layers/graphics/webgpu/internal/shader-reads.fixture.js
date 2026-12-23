/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each draw's shaders read of their constants, as the GPU had them: the registers a
 * stage's WGSL names, and the bytes bound where it declares them, read at the submit that
 * carries the draw. It says nothing of where or how often a block was laid, so two ways of
 * laying the same constants compare equal draw by draw, and a value a shader does not read
 * is no difference.
 */

/** The names a stage's WGSL gives its constant files (`d3d9/wgsl.js` `moduleHeader`). */
const FILES = /** @type {const} */ (['c', 'ci', 'cb']);

/**
 * @typedef {Object} FileReads  one constant file a stage declares
 * @property {number} group
 * @property {number} binding
 * @property {number} count  registers declared: four words each; a boolean file's four booleans
 * @property {number[]} registers  those the shader reads, in order
 * @property {boolean} whole  an index worked out as it runs reaches any of them
 */

/** @typedef {Partial<Record<'c' | 'ci' | 'cb', FileReads>>} StageReads */

/**
 * What stands between the bracket at `open` and the one that closes it.
 * @param {string} text @param {number} open
 */
const bracketed = (text, open)=>{
    let depth = 0;
    for (let at = open; at < text.length; at++)
    {
        depth += text[at] === '[' ? 1 : text[at] === ']' ? -1 : 0;
        if (depth === 0)
        {
            return text.slice(open + 1, at);
        }
    }
    throw new Error('a constant index without an end');
};

/**
 * The constant files a stage's module declares, and what it reads of each. A module that
 * declares none (the fixed function's) answers none.
 * @param {string} wgsl @returns {StageReads}
 */
export function constantReads(wgsl){
    const code = wgsl.replace(/\/\/.*$/gm, '');
    const named = new Map([...code.matchAll(/const (_\w+) = (\d+);/g)]
        .map(match=>[match[1], match[2]]));
    /** @type {StageReads} */
    const reads = {};
    for (const file of FILES)
    {
        const declared = new RegExp('@group\\((\\d+)\\) @binding\\((\\d+)\\) var<uniform> '
            + `${file}: array<\\w+, (\\d+)>`).exec(code);
        if (!declared)
        {
            continue;
        }
        const count = Number(declared[3]);
        /** @type {Set<number>} */
        const registers = new Set();
        let whole = false;
        for (const match of code.matchAll(new RegExp(`\\b${file}\\[`, 'g')))
        {
            const index = bracketed(code, match.index + file.length)
                .replace(/_\w+/g, name=>named.get(name) ?? name);
            if (/^\d+( \+ \d+)*$/.test(index))
            {
                registers.add(index.split(' + ').reduce((sum, part)=>sum + Number(part), 0));
            }
            else
            {
                whole = true;
            }
        }
        reads[file] = { group: Number(declared[1]), binding: Number(declared[2]), count, whole,
            registers: whole ? Array.from({ length: count }, (_, k)=>k)
                : [...registers].sort((a, b)=>a - b) };
    }
    return reads;
}

/**
 * @typedef {Object} StageDrawn  a stage of a draw
 * @property {any} module  its shader module
 * @property {StageReads} reads
 * @property {Partial<Record<'c' | 'ci' | 'cb', Uint32Array>>} bits  each file as bound, a copy
 * @property {Uint32Array | null} fixed  the fixed function's block, whole, where the stage is its
 */

/**
 * Every draw a fake device that keeps its log is given, told with what its stages' constants
 * held once it was submitted. Reads the log as it is written and keeps none of it.
 *
 * @param {{ calls: any[] }} gpu
 * @param {(draw: { vertex: StageDrawn, pixel: StageDrawn, pipeline: any,
 *     groups: any[] }) => void} told
 * @param {() => boolean} [wanted]  whether the draws being submitted are to be told: a long load
 *     before the frames looked at need not be read
 */
export function watchDraws(gpu, told, wanted = ()=>true){
    gpu.calls.push = drawFeed(told, wanted);
}

/**
 * The draws of a log a fake device kept, as `watchDraws` tells them, their constants as the
 * buffers hold them now: for a log of one frame.
 * @param {any[]} calls
 */
export function drawsOf(calls){
    /** @type {Parameters<Parameters<typeof watchDraws>[1]>[0][]} */
    const draws = [];
    calls.forEach(drawFeed(draw=>draws.push(draw)));
    return draws;
}

/** @param {Parameters<typeof watchDraws>[1]} told @param {() => boolean} [wanted] */
function drawFeed(told, wanted = ()=>true){
    /** @type {WeakMap<object, StageReads>} */
    const known = new WeakMap();
    /** @type {WeakMap<object, { pipeline: any, groups: any[] }>} */
    const passes = new WeakMap();
    /** @type {{ pipeline: any, groups: any[] }[]} */
    let waiting = [];
    /** @param {any} module @param {any[]} groups @returns {StageDrawn} */
    const stage = (module, groups)=>{
        let reads = known.get(module);
        if (reads === undefined)
        {
            reads = constantReads(module.descriptor.code);
            known.set(module, reads);
        }
        /** @type {StageDrawn['bits']} */
        const bits = {};
        for (const file of FILES)
        {
            const read = reads[file];
            if (read === undefined)
            {
                continue;
            }
            const bound = groups[read.group]?.resolved
                .find((/** @type {any} */ one)=>one.binding === read.binding);
            if (!bound || bound.size < read.count * 16)
            {
                throw new Error(`a draw reads ${read.count} registers of ${file} and is bound `
                    + (bound ? `${bound.size} bytes` : 'none'));
            }
            const copy = bound.range;
            bits[file] = new Uint32Array(copy.buffer, copy.byteOffset, copy.byteLength >>> 2);
        }
        const own = /@group\((\d+)\) @binding\((\d+)\) var<uniform> uniforms:/
            .exec(module.descriptor.code);
        const block = own && groups[Number(own[1])]?.resolved
            .find((/** @type {any} */ one)=>one.binding === Number(own[2])).range;
        return { module, reads, bits, fixed: block
            ? new Uint32Array(block.buffer, block.byteOffset, block.byteLength >>> 2) : null };
    };
    /** @param {any} call */
    return call=>{
        switch (call.op)
        {
            case 'beginRenderPass':
                passes.set(call.pass, { pipeline: null, groups: [] });
                break;
            case 'setPipeline':
                /** @type {any} */ (passes.get(call.pass)).pipeline = call.pipeline;
                break;
            case 'setBindGroup':
                if (call.pass)
                {
                    /** @type {any} */ (passes.get(call.pass)).groups[call.index] = call;
                }
                break;
            case 'draw':
            case 'drawIndexed':
            {
                const { pipeline, groups } = /** @type {any} */ (passes.get(call.pass));
                waiting.push({ pipeline, groups: [...groups] });
                break;
            }
            case 'submit':
            {
                // The frame's writes have all landed, and no later frame's has.
                const drawn = waiting;
                waiting = [];
                for (const { pipeline, groups } of wanted() ? drawn : [])
                {
                    const { vertex, fragment } = pipeline.descriptor;
                    told({ pipeline, groups, vertex: stage(vertex.module, groups),
                        pixel: stage((fragment ?? vertex).module, groups) });
                }
                break;
            }
            default:
        }
        return 0;
    };
}
