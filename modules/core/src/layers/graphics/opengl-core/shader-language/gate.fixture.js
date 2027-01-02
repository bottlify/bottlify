/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shading language in Rust and in JavaScript asked the same, each answering as text: what a
 * shader's compile says, all a program is told of a link, and every line of its WGSL but the
 * entry points, which are each renderer's own.
 */

import { utf8 } from '../../../../system/text.js';
import { compileShader } from '../../opengl/context-glsl.js';
import { linkProgram } from '../../opengl/glsl-link.js';
import { emitStage } from '../../opengl/glsl-wgsl.js';
import { glslName, innermost } from '../../opengl/glsl-types.js';
import { canonicalAttribName } from '../../opengl/arb-program.js';

/** @typedef {'vertex' | 'tessControl' | 'tessEvaluation' | 'geometry' | 'fragment' | 'compute'}
 *     Stage */
/** @type {readonly Stage[]} */
export const STAGES = ['vertex', 'tessControl', 'tessEvaluation', 'geometry', 'fragment',
    'compute'];

/**
 * @typedef {Object} Asked  what a program says before it links
 * @property {[string, number][]} [attributes]
 * @property {[string, number, number][]} [outputs]
 * @property {string[]} [feedback]
 * @property {boolean} [separate]
 * @property {boolean} [flat]
 * @property {boolean} [twoSide]
 */

/** @typedef {{ stage: Stage, sources: readonly string[] }} Source */

/** The bytes a shader given may have. */
const ROOM = 4 << 20;

/** The Rust module, in a memory of its own. @param {BufferSource} bytes */
export async function rustLanguage(bytes){
    const memory = new WebAssembly.Memory({ initial: 64, maximum: 8192 });
    /** @type {Map<number, number>} the bytes of each block handed out */
    const held = new Map();
    /** @type {[number, number][]} the blocks given back: where, and how many bytes */
    const free = [];
    let top = 0;
    const take = (/** @type {number} */ asked)=>{
        const size = Math.ceil(asked / 65536) * 65536;
        const k = free.findIndex(([, one])=>one >= size && one < size * 2);
        if (k >= 0)
        {
            const [[at, whole]] = free.splice(k, 1);
            held.set(at, whole);
            return at;
        }
        const at = top;
        top += size;
        const more = top - memory.buffer.byteLength;
        if (more > 0)
        {
            memory.grow(Math.ceil(more / 65536));
        }
        held.set(at, size);
        return at;
    };
    const give = (/** @type {number} */ at)=>{
        free.push([at, held.get(at) ?? 0]);
        held.delete(at);
    };
    const { instance } = await WebAssembly.instantiate(bytes, { env: { memory, take, give } });
    const wasm = /** @type {any} */ (instance.exports);
    top = Math.ceil(wasm.__heap_base.value / 65536) * 65536;
    const input = take(ROOM);
    held.delete(input);
    const answer = ()=>utf8.decode(new Uint8Array(memory.buffer, wasm.answer(),
        wasm.answer_bytes()).slice());
    /** @param {Uint32Array} words @param {string} entry @param {Stage} stage
     * @param {readonly [number, number][]} constants */
    const lift = (words, entry, stage, constants)=>{
        const name = utf8.encode(entry);
        const all = new Uint32Array(memory.buffer, input);
        all.set(constants.map(one=>one[0]));
        all.set(constants.map(one=>one[1]), constants.length);
        all.set(words, 2 * constants.length);
        const text = 2 * constants.length + words.length;
        new Uint8Array(memory.buffer).set(name, input + 4 * text);
        const ok = !!wasm.lift(input, constants.length, words.length, name.length,
            STAGES.indexOf(stage));
        const made = { ok, text: answer() };
        wasm.clear();
        return made;
    };
    /** @param {Source} source */
    const compile = ({ stage, sources })=>{
        const parts = sources.map(one=>utf8.encode(one));
        new Uint32Array(memory.buffer, input, parts.length).set(parts.map(one=>one.length));
        let at = input + 4 * parts.length;
        for (const part of parts)
        {
            new Uint8Array(memory.buffer, at, part.length).set(part);
            at += part.length;
        }
        const ok = !!wasm.shader(input, parts.length, STAGES.indexOf(stage));
        return { ok, log: answer() };
    };
    return {
        compile, lift,
        /** The blocks of the run's memory held now. */
        held: ()=>held.size,
        /** What is held once all is let go of: nothing. */
        left: ()=>{
            wasm.clear();
            return held.size;
        },
        /** @param {readonly Source[]} shaders @param {Asked} [asked] */
        link: (shaders, asked = {})=>{
            wasm.clear();
            shaders.forEach(compile);
            const ask = (/** @type {number} */ kind, /** @type {string} */ name, a = 0, b = 0)=>{
                const length = utf8.encodeInto(name, new Uint8Array(memory.buffer, input,
                    65536)).written;
                wasm.ask(kind, input, length, a, b);
            };
            asked.attributes?.forEach(([name, at])=>ask(0, name, at));
            asked.outputs?.forEach(([name, at, index])=>ask(1, name, at, index));
            asked.feedback?.forEach(name=>ask(asked.separate ? 3 : 2, name));
            const ok = !!wasm.linked(!!asked.flat, !!asked.twoSide);
            return { ok, text: answer() };
        },
    };
}

/**
 * The same text for the same program: a float as the number it is, as the two print the last
 * digit of one each its own way, and a stage that has no WGSL without the reason.
 *
 * @param {string} text
 */
export const plain = text=>text.replace(/\b\d+\.?\d*(e[+-]?\d+)?(?=f\b)/g, number=>
    String(Math.fround(Number(number)))).replace(/^(\w+ refused:).*$/gm, '$1');

/**
 * The JavaScript's text with a structure a stage declares once: it writes one for each block of a
 * name, which is no WGSL. Null where the two have other members, and one name for both.
 *
 * @param {string} text
 */
export function withoutTwins(text){
    let apart = false;
    const stages = text.split(/^(?=== )/m).map(stage=>{
        /** @type {Map<string, string>} */
        const met = new Map();
        return stage.replace(/^struct (\w+) \{\n[^}]*\};\n\n/gm, (whole, name)=>{
            const other = met.get(name);
            met.set(name, whole);
            apart ||= other !== undefined && other !== whole;
            return other === undefined ? whole : '';
        });
    });
    return apart ? null : stages.join('');
}

/**
 * Whether the two shaders of a program declare a structure of one name with other members. The
 * JavaScript takes the two for one type and reads the values of the one as the other's; the Rust
 * refuses the link, as OpenGL does.
 *
 * @param {readonly string[]} shaders  their texts
 */
export function structuresDiffer([first, second]){
    const of = (/** @type {string} */ text)=>new Map([...(text ?? '')
        .matchAll(/struct (\w+)\s*\{([^}]*)\}/g)].map(([, name, body])=>[name, body]));
    const others = of(second);
    return [...of(first)].some(([name, body])=>others.has(name) && others.get(name) !== body);
}

/** @param {Source} source */
export function compiledInJavaScript({ stage, sources }){
    const { ok, log } = compileShader(sources, stage);
    // It names the versions of tessellation twice for a stage of it.
    return { ok, log: log.replace(/(, 4\.\d0){7}(?=\n)/, '').replace(/3\.30(?=\n)/,
        '3.30, 4.00, 4.10, 4.20, 4.30, 4.40, 4.50, 4.60') };
}

/** A list as Rust prints it. @param {readonly unknown[] | undefined} list */
const listed = list=>`[${(list ?? []).join(', ')}]`;

/** @param {Record<string, any>} stages */
const stageBits = stages=>STAGES.reduce((bits, stage, k)=>bits | (stages[stage] ? 1 << k : 0), 0);

/** @param {any} program @returns {string[]} */
function told(program){
    /** @type {string[]} */
    const lines = [];
    for (const one of program.attributes)
    {
        lines.push(`attribute ${one.name} ${glslName(one.type)} ${one.location}`);
    }
    lines.push(`fixed ${program.builtinAttributes.join(' ')}`);
    for (const one of program.uniforms)
    {
        lines.push(`uniform ${one.name} ${glslName(one.type)} ${one.size} ${one.location}`
            + ` ${one.offset} ${one.words}`);
    }
    lines.push(`store ${program.storeWords}`);
    /** @type {[number, number][]} */
    const defaults = [];
    const bits = new DataView(new ArrayBuffer(4));
    const { floats, ints } = program.defaults;
    for (let k = 0; k < floats.length; k += 2)
    {
        bits.setFloat32(0, floats[k + 1]);
        defaults.push([floats[k], bits.getUint32(0)]);
    }
    for (let k = 0; k < ints.length; k += 2)
    {
        defaults.push([ints[k], ints[k + 1] >>> 0]);
    }
    lines.push(...defaults.sort(([a], [b])=>a - b).map(([at, value])=>`default ${at} ${value}`));
    for (const one of program.samplers)
    {
        lines.push(`sampler ${one.leaf.base} ${one.element}`);
    }
    for (const one of program.images)
    {
        lines.push(`image ${one.leaf.base} ${one.element} ${one.format} ${one.binding}`);
    }
    lines.push(`data ${program.writesData}`);
    for (const one of program.outputs)
    {
        lines.push(`output ${one.name} ${glslName(one.type)} ${one.location} ${one.index}`);
    }
    const block = (/** @type {string} */ kind, /** @type {any} */ one)=>
        `${kind} ${one.name} ${one.size} ${one.binding} ${stageBits(one.stages)}`;
    lines.push(...program.blocks.map((/** @type {any} */ one)=>block('block', one)));
    for (const one of program.blockUniforms)
    {
        lines.push(`member ${one.name} ${glslName(one.type)} ${one.size} ${one.block}`
            + ` ${one.offset} (${one.arrayStride}, ${one.matrixStride}) ${one.rowMajor}`);
    }
    lines.push(...program.storageBlocks.map((/** @type {any} */ one)=>block('storage', one)));
    for (const one of program.counters)
    {
        lines.push(`counter ${one.name} ${one.binding} ${one.offset} ${one.count}`
            + ` ${stageBits(one.stages)}`);
    }
    for (const stage of STAGES)
    {
        const table = program.subroutines[stage];
        lines.push(...(table?.functions ?? []).map((/** @type {any} */ one)=>
            `subroutine ${stage} ${one.name} ${one.index}`));
        lines.push(...(table?.uniforms ?? []).map((/** @type {any} */ one)=>
            `chooses ${stage} ${one.name} ${one.location} ${listed(one.compatible)}`));
    }
    if (program.localSize)
    {
        lines.push(`group ${program.localSize.join(' ')}`);
    }
    const shape = program.geometryLayout;
    if (shape)
    {
        lines.push(`geometry ${shape.input} ${shape.inputVertices} ${shape.output}`
            + ` ${shape.outputVertices} ${shape.maxVertices} ${shape.invocations}`);
    }
    const patch = program.tessLayout;
    if (patch)
    {
        lines.push(`patch ${patch.mode} ${patch.spacing} ${patch.order} ${patch.pointMode}`
            + ` ${patch.vertices}`);
    }
    for (const [stage, inputs] of Object.entries({ geometry: program.geometryInputs,
        control: program.controlInputs, evaluation: program.evaluationInputs,
        patch: program.patchInputs }))
    {
        lines.push(...inputs.map((/** @type {any} */ one)=>`fed ${stage} ${one.name}`
            + ` ${glslName(one.type)} ${one.vertexPath ?? one.fromPath}`
            + ` ${one.geometryPath ?? one.path}`));
    }
    const feedback = program.feedback;
    if (feedback)
    {
        lines.push(`feedback ${feedback.mode === 'separate'} ${listed(feedback.strides)}`);
        lines.push(...feedback.varyings.map((/** @type {any} */ one)=>
            `captured ${one.name} ${one.size} ${one.path ?? ''} ${one.buffer} ${one.word}`));
    }
    return lines;
}

/** An entry point's text, and the structure only it has. @type {Record<string, RegExp>} */
const ENTRY = { vertex: /\n\n@vertex\nfn vertexMain[^]*$/,
    fragment: /\n\n@fragment\nfn fragmentMain[^]*$/, compute: /\n\n@compute [^]*$/ };
/** A line that fills a variable from what the stage is given, or the entry point's first. */
const FILLED = /^ {4}[vfc](g_\w+(\[\d\]|\.m_\w+)* = input\.|g_\w+ = .*vertex\.|gl_)|^fn /;
const OWN = /struct FragmentOut \{[^]*?\n\};\n\n|\n@group\(\d\) @binding\(\d+\) var<uniform> [vfcey]u: \w+;/g;

/**
 * A stage without its atomic counters, which the JavaScript gives a place among the uniforms
 * that nothing reads.
 *
 * @param {any} linked
 */
const withoutCounters = linked=>(linked ? { ...linked, globals: linked.globals.filter(
    (/** @type {any} */ one)=>innermost(one.type).kind !== 'atomic') } : linked);

/** @param {any} program @param {Asked} asked @returns {string[]} */
function written(program, asked){
    // Every attribute has an array: one that has none is the renderer's to read.
    const attributes = Array.from({ length: 16 }, (_, location)=>({ location, slot: 0, offset: 0,
        name: canonicalAttribName(location), components: 4, scalar: 'f32', format: 'float32x4' }));
    const options = /** @type {any} */ ({ attributes, flat: !!asked.flat,
        twoSide: !!asked.twoSide, alphaFunc: null, targets: 1, compare: ()=>'',
        fixed: { texcoords: [], back: false, end: ()=>[] } });
    const last = ['geometry', 'tessEvaluation', 'vertex'].find(stage=>program[stage]);
    /** @type {Record<string, string[]>} */
    const made = {};
    /** @type {any[]} */
    let fields = [];
    /** @param {Stage} stage @param {any} [more] @param {'glsl' | 'fixed'} [partner] */
    const emitted = (stage, more, partner = program.fragment && program.vertex
        && (stage === last || stage === 'fragment') ? 'glsl' : 'fixed')=>emitStage({ ...program,
        [stage]: withoutCounters(program[stage]) }, stage,
    { ...options, limited: !!program.tessEvaluation, ...more },
    stage === 'fragment' ? fields : null, partner);
    // What a stage passes is known once the last before the rasterizer is written.
    for (const stage of [last, ...STAGES.filter(one=>one !== last)])
    {
        if (stage && program[stage])
        {
            made[stage] = oneWritten(/** @type {Stage} */ (stage), emitted, all=>{ fields = all; },
                stage === last);
        }
    }
    const passed = last ? fields.map(one=>`passed ${one.interpolate
        ?? (one.flat ? '@interpolate(flat) ' : '')}${one.field}: ${one.type} = ${one.source}`)
        : [];
    return STAGES.flatMap(stage=>(stage === 'vertex' && program.vertex
        && !/refused/.test(made.vertex[0]) ? [...between(program, emitted), ...passed] : [])
        .concat(made[stage] ?? []));
}

/** What the vertex stage's pass keeps of a vertex. @param {any} program @param {any} emitted */
function between(program, emitted){
    if (!program.geometry && !program.tessEvaluation)
    {
        return [];
    }
    const { code } = emitted('vertex', { attributes: [], compute: true });
    return [...code.matchAll(/^ {4}vsOut\[base(?: \+ (\d+)u)?\] = (.*);$/gm)]
        .map(([, at, value])=>`register ${at ?? 0} ${value}`);
}

/**
 * @param {Stage} stage @param {any} emitted @param {(fields: any[]) => void} pass
 * @param {boolean} last
 */
function oneWritten(stage, emitted, pass, last){
    /** @type {string[]} */
    let initial = [];
    let made;
    try
    {
        made = emitted(stage, { entry: (/** @type {any} */ given)=>{
            ({ initial } = given);
            return '';
        } });
    }
    catch (e){
        return [`${stage} refused: ${/** @type {Error} */ (e).message}`];
    }
    last && pass(made.fields);
    const entry = ENTRY[stage]?.exec(made.code)?.[0] ?? '';
    const body = made.code.slice(0, made.code.length - entry.length).replace(OWN, '');
    const lines = [`== ${stage}`, body, '=='];
    // The lines before main that fill nothing from outside: the globals' initializers.
    const before = entry.split(`\n    ${stage[0]}main();`)[0].split('\n');
    const filled = before.map(line=>FILLED.test(line)).lastIndexOf(true);
    lines.push(...(entry ? before.slice(filled + 1) : initial).map(line=>`initial ${line}`));
    if (made.plan)
    {
        const at = made.plan.idBias;
        lines.push(`plan ${made.plan.words} ${at === undefined ? 'None' : `Some(${at})`}`);
        for (let k = 0; k < made.plan.copies.length; k += 3)
        {
            lines.push(`copy ${made.plan.copies.subarray(k, k + 3).join(' ')}`);
        }
        lines.push(...made.plan.state.map((/** @type {any} */ one)=>
            `state ${one.name} ${one.offset}`));
    }
    lines.push(`uses ${listed(made.usedSamplers)} ${listed(made.usedBlocks)}`
        + ` ${listed(made.usedStorage)} ${listed(made.writtenStorage)}`);
    lines.push(`counters ${listed(made.usedCounters)}`);
    lines.push(...made.usedImages.map((/** @type {any} */ one)=>`imaged ${one.index}`
        + ` ${one.access !== 'write-only'} ${one.access !== 'read-only'}`));
    return lines;
}

/** @param {readonly Source[]} shaders @param {Asked} [asked] */
export function linkedInJavaScript(shaders, asked = {}){
    /** @type {Record<string, any[]>} */
    const units = {};
    for (const { stage, sources } of shaders)
    {
        const { unit } = compileShader(sources, stage);
        if (unit)
        {
            (units[stage] ??= []).push(unit);
        }
    }
    const result = linkProgram(/** @type {any} */ ({ vertex: [], fragment: [], ...units,
        attribBindings: new Map(asked.attributes),
        fragDataBindings: new Map((asked.outputs ?? []).map(([name, location, index])=>
            [name, { location, index }])),
        ...asked.feedback?.length ? { feedback: { names: asked.feedback,
            mode: asked.separate ? 'separate' : 'interleaved' } } : {} }));
    return result.ok
        ? { ok: true, text: `${[...told(result.program), ...written(result.program, asked)]
            .join('\n')}\n` }
        : { ok: false, text: result.log };
}
