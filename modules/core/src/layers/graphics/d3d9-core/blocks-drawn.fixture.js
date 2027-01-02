/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The constants each draw of the Direct3D 7 to 9 core was given, a stage at a time, as the GPU had
 * them at the submit that carried the draw. Each stage's WGSL declares its block as one structure;
 * what lies past it in the buffer is the next block's and is left out.
 */

const SCALARS = /** @type {Record<string, number>} */ ({ f32: 4, i32: 4, u32: 4 });
const BLOCK = /@group\((\d+)\)\s*@binding\((\d+)\)\s*var<uniform>\s*(\w+)\s*:\s*([^;]+);/g;

/** @typedef {{ size: number, align: number }} Laid  in bytes */
/** @typedef {{ type: string, at: number, size: number }} Field */
/** @typedef {{ code: string, blocks: Record<string, Uint32Array>,
 *     fields: Record<string, Record<string, Field>>, shared: boolean }} StageBlocks
 *     by the names the shader gives them, the fields it does not name zeros; `shared`: every one
 *     was given to an earlier draw too */

/** The parts of a list, those within brackets whole. @param {string} text */
const parts = text=>text.split(/,(?![^<]*>)/).map(one=>one.trim()).filter(Boolean);
/** @param {number} at @param {number} align */
const aligned = (at, align)=>Math.ceil(at / align) * align;

/** How WGSL lays a uniform's type out. @param {string} code @param {string} type @returns {Laid} */
function laidOf(code, type){
    const vector = /^vec([234])<?([fiu])(?:32>)?$/.exec(type);
    if (vector)
    {
        const size = Number(vector[1]) * 4;
        return { size, align: size === 8 ? 8 : 16 };
    }
    const matrix = /^mat(\d)x4<?f(?:32>)?$/.exec(type);
    if (matrix)
    {
        return { size: Number(matrix[1]) * 16, align: 16 };
    }
    const array = /^array<(.+),\s*(\d+)u?>$/.exec(type);
    if (array)
    {
        const one = laidOf(code, array[1].trim());
        return { size: aligned(one.size, one.align) * Number(array[2]), align: one.align };
    }
    return type in SCALARS ? { size: 4, align: 4 } : structOf(code, type);
}

/** @param {string} code @param {string} name @returns {Laid & { fields: Record<string, Field> }} */
function structOf(code, name){
    const text = new RegExp(`struct\\s+${name}\\s*\\{([^}]*)\\}`).exec(code)?.[1];
    if (text === undefined)
    {
        throw new Error(`a uniform of a type not known here: ${name}`);
    }
    let size = 0, align = 16;
    /** @type {Record<string, Field>} */
    const fields = {};
    for (const part of parts(text))
    {
        const [, field, type] = /** @type {RegExpExecArray} */ (/^(\w+)\s*:\s*(.+)$/.exec(part));
        const laid = laidOf(code, type);
        const at = aligned(size, laid.align);
        fields[field] = { type, at, size: laid.size };
        size = at + laid.size;
        align = Math.max(align, laid.align);
    }
    return { size: aligned(size, align), align, fields };
}

/**
 * @param {{ calls: any[] }} gpu  a fake device's log
 * @returns {{ vertex: StageBlocks, pixel: StageBlocks }[]} draw after draw, added to as each
 *     submit lands
 */
export function blocksDrawn(gpu){
    /** @type {{ vertex: StageBlocks, pixel: StageBlocks }[]} */
    const drawn = [];
    /** @type {Map<string, { code: string, blocks: any[] }>} */
    const known = new Map();
    /** @param {any} module */
    const declared = module=>{
        const code = module.descriptor.code.replace(/\/\*[^]*?\*\/|\/\/.*$/gm, '');
        const made = known.get(code) ?? { code, blocks: [...code.matchAll(BLOCK)]
            .map(([, group, binding, name, type])=>({ group: +group, binding: +binding, name,
                laid: structOf(code, type.trim()) })) };
        known.set(code, made);
        return made;
    };
    /** @type {{ pipeline: any, groups: any[] }[]} */
    let waiting = [];
    /** @type {WeakMap<object, { pipeline: any, groups: any[] }>} */
    const passes = new WeakMap();
    /** @param {any} module @param {any[]} groups @param {Set<string>} had @returns {StageBlocks} */
    const stage = (module, groups, had)=>{
        const { code, blocks } = declared(module);
        /** @type {StageBlocks} */
        const held = { code, blocks: {}, fields: {}, shared: blocks.length > 0 };
        for (const { group, binding, name, laid } of blocks)
        {
            const { range } = groups[group].resolved
                .find((/** @type {any} */ one)=>one.binding === binding);
            if (range.byteLength < laid.size)
            {
                throw new Error(`${name} of ${laid.size} bytes is bound to ${range.byteLength}`);
            }
            const block = new Uint32Array(range.slice(0, laid.size).buffer);
            for (const [field, { at, size }] of Object.entries(laid.fields))
            {
                // What the shader does not read is no difference, and may be left unwritten.
                if (!new RegExp(`\\b${name}\\.${field}\\b`).test(code))
                {
                    block.fill(0, at / 4, (at + size) / 4);
                }
            }
            held.blocks[name] = block;
            held.fields[name] = laid.fields;
            const place = `${name} ${group} ${range.byteOffset}`;
            held.shared &&= had.has(place);
            had.add(place);
        }
        return held;
    };
    const kept = gpu.calls;
    const push = kept.push;
    kept.push = (...calls)=>{
        for (const call of calls)
        {
            const pass = call.pass && passes.get(call.pass);
            if (call.op === 'beginRenderPass')
            {
                passes.set(call.pass, { pipeline: null, groups: [] });
            }
            else if (pass && call.op === 'setPipeline')
            {
                pass.pipeline = call.pipeline;
            }
            else if (pass && call.op === 'setBindGroup')
            {
                pass.groups[call.index] = call;
            }
            else if (pass && (call.op === 'draw' || call.op === 'drawIndexed'))
            {
                waiting.push({ pipeline: pass.pipeline, groups: [...pass.groups] });
            }
            else if (call.op === 'submit')
            {
                /** @type {Set<string>} */
                const had = new Set();
                for (const { pipeline: { descriptor: { vertex, fragment } }, groups } of waiting)
                {
                    drawn.push({ vertex: stage(vertex.module, groups, had),
                        pixel: stage((fragment ?? vertex).module, groups, had) });
                }
                waiting = [];
            }
        }
        return push.apply(kept, calls);
    };
    return drawn;
}
