/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The least a Direct3D 9 draw by shader costs in JavaScript: the command ring of
 * `bench/d3d9-ring-draws.mjs` played in one pass over flat arrays, each question asked again
 * only where a command changed its answer. It knows that bench's shaders and nothing past them
 * - no fixed function, no buffer or texture written between draws, no query, no second target -
 * so it is a floor to hold the engine's time against, not a renderer. What it asks of the
 * device is held to the engine's own calls (`differencesOf`): a floor that did less would lie.
 */

import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DPT } from '../../modules/core/src/layers/graphics/d3d8/constants.js';
import { D3DRS } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { FNV_OFFSET, FNV_PRIME } from '../../modules/core/src/system/hash.js';

/** The commands it plays, by the slot a record begins with. */
const [DECLARATION, VERTEX_SHADER, PIXEL_SHADER, STREAM, INDICES, TEXTURE, RENDER_STATE,
    SAMPLER_STATE, VERTEX_CONSTANTS, PIXEL_CONSTANTS, DRAW] = ['SetVertexDeclaration',
    'SetVertexShader', 'SetPixelShader', 'SetStreamSource', 'SetIndices', 'SetTexture',
    'SetRenderState', 'SetSamplerState', 'SetVertexShaderConstantF', 'SetPixelShaderConstantF',
    'DrawIndexedPrimitive'].map(commandSlot);

/** The render states a pipeline is made by. */
const PIPELINE_STATES = Int32Array.from(['ZENABLE', 'FILLMODE', 'SHADEMODE', 'ZWRITEENABLE',
    'ALPHATESTENABLE', 'SRCBLEND', 'DESTBLEND', 'CULLMODE', 'ZFUNC', 'ALPHAFUNC',
    'ALPHABLENDENABLE', 'FOGENABLE', 'STENCILENABLE', 'STENCILFAIL', 'STENCILZFAIL',
    'STENCILPASS', 'STENCILFUNC', 'STENCILMASK', 'STENCILWRITEMASK', 'COLORWRITEENABLE',
    'BLENDOP'].map(name=>/** @type {any} */ (D3DRS)[name]));
/** Behind the states: both shaders, the declaration, the stride. */
const PIPELINE_WORDS = PIPELINE_STATES.length + 4;
/** A texture, the shader that reads it, the sampler's states. */
const GROUP_WORDS = 2 + 14;
/** What the bench's shaders read: c0 to c3 and the half pixel's shift, and c0. */
const VERTEX_WORDS = 16;
const PIXEL_WORDS = 4;
/** What a uniform's place is a multiple of, in words. */
const UNIFORM_STEP = 64;
/** The most objects, pipelines or groups; a table of them is a power of two, half empty. */
const MOST = 2048;
const MASK = MOST * 2 - 1;

/** Rows of `width` words by their content, each with a number from 1. @param {number} width */
function wordRows(width){
    const slots = new Int32Array(MASK + 1);
    const rows = new Int32Array(MOST * width);
    let count = 0;
    const key = new Int32Array(width);
    return {
        key,
        /** The number of the row `key` holds, made where there is none. */
        number(){
            let hash = FNV_OFFSET | 0;
            for (let k = 0; k < width; k++)
            {
                hash = Math.imul(hash ^ key[k], FNV_PRIME);
            }
            for (let at = (hash ^ hash >>> 15) & MASK; ; at = at + 1 & MASK)
            {
                const number = slots[at];
                if (number === 0)
                {
                    if (++count === MOST)
                    {
                        throw new Error(`plain-draws: ${MOST} rows of ${width} words`);
                    }
                    slots[at] = count;
                    rows.set(key, count * width);
                    return count;
                }
                let k = 0;
                while (k < width && rows[number * width + k] === key[k])
                {
                    k++;
                }
                if (k === width)
                {
                    return number;
                }
            }
        },
    };
}

/** @param {number} type @param {number} count of primitives */
const verticesOf = (type, count)=>(type === D3DPT.TRIANGLELIST ? count * 3
    : type === D3DPT.TRIANGLESTRIP || type === D3DPT.TRIANGLEFAN ? count + 2
        : type === D3DPT.LINELIST ? count * 2 : type === D3DPT.LINESTRIP ? count + 1 : count);

/** A pass that counts what it is asked and, `keeping`, writes it down. */
export function countingPass(){
    /** @type {any[][]} */
    const asked = [];
    const pass = {
        asked, keeping: false, calls: 0,
        /** @param {{ number: number }} pipeline */
        setPipeline(pipeline){
            pass.calls++;
            pass.keeping && asked.push(['setPipeline', pipeline.number]);
        },
        /** @param {number} index @param {{ number: number }} group @param {Uint32Array} [offsets] */
        setBindGroup(index, group, offsets){
            pass.calls++;
            pass.keeping && asked.push(['setBindGroup', index, group.number, offsets?.[0]]);
        },
        /** @param {number} slot @param {{ number: number }} buffer @param {number} offset */
        setVertexBuffer(slot, buffer, offset){
            pass.calls++;
            pass.keeping && asked.push(['setVertexBuffer', buffer.number, offset, slot]);
        },
        /** @param {{ number: number }} buffer @param {string} format @param {number} offset */
        setIndexBuffer(buffer, format, offset){
            pass.calls++;
            pass.keeping && asked.push(['setIndexBuffer', buffer.number, offset, format]);
        },
        /** @param {number[]} args */
        drawIndexed(...args){
            pass.calls++;
            pass.keeping && asked.push(['drawIndexed', args]);
        },
    };
    return pass;
}

/**
 * @param {{ pointers: number[], pass: ReturnType<typeof countingPass>, width: number,
 *     height: number, uniformBytes: number }} options  `pointers`: every object the ring names
 */
export function createPlainDraws({ pointers, pass, width, height, uniformBytes }){
    const things = Array.from({ length: MOST }, (_, number)=>({ number }));
    const objects = new Int32Array((MASK + 1) * 2);
    /** @param {number} pointer */
    const slotOf = pointer=>Math.imul(pointer >>> 4, 0x9e3779b1) & MASK;
    for (const [index, pointer] of pointers.entries())
    {
        let at = slotOf(pointer);
        while (objects[at * 2] !== 0)
        {
            at = at + 1 & MASK;
        }
        objects[at * 2] = pointer;
        objects[at * 2 + 1] = index + 1;
    }
    /** An object's number, 0 for none. @param {number} pointer */
    const numberOf = pointer=>{
        for (let at = slotOf(pointer); objects[at * 2] !== 0; at = at + 1 & MASK)
        {
            if (objects[at * 2] === pointer)
            {
                return objects[at * 2 + 1];
            }
        }
        return 0;
    };

    const pipelines = wordRows(PIPELINE_WORDS);
    const groups = wordRows(GROUP_WORDS);
    const uniforms = new Int32Array(uniformBytes >> 2);
    const shift = new Int32Array(Float32Array.of(2 / width, -2 / height, 0, 0).buffer);
    const states = new Int32Array(256);
    const ofPipeline = new Uint8Array(256);
    PIPELINE_STATES.forEach(state=>{
        ofPipeline[state] = 1;
    });
    const textures = new Int32Array(16);
    const samplers = new Int32Array(16 * 16);
    const vertexConstants = new Int32Array(256 * 4);
    const pixelConstants = new Int32Array(224 * 4);
    const offsets = new Uint32Array(1);
    let [declaration, vertexShader, pixelShader, buffer, bufferAt, stride, indices] =
        [0, 0, 0, 0, 0, 0, 0];
    // What changed since the last draw asked, and its answers.
    let [newPipeline, newVertex, newPixel, newGroup] = [true, true, true, true];
    let [pipeline, group, vertexAt, pixelAt, top] = [0, 0, 0, 0, 0];
    // What the pass has.
    let [setPipeline, setGroup, setVertexAt, setPixelAt, setBuffer, setBufferAt, setIndices,
        setIndicesAt] = [0, 0, -1, -1, 0, 0, 0, 0];

    /**
     * Constants laid down, and whether one of the first `read` words changed.
     *
     * @param {Int32Array} into @param {Int32Array} words @param {number} from
     * @param {number} at @param {number} length @param {number} read
     */
    const layConstants = (into, words, from, at, length, read)=>{
        let changed = 0;
        for (let k = 0; k < length; k++)
        {
            const value = words[from + k];
            if (at + k < read)
            {
                changed |= into[at + k] ^ value;
            }
            into[at + k] = value;
        }
        return changed !== 0;
    };
    /** @param {number} type @param {number} base @param {number} first @param {number} count */
    const draw = (type, base, first, count)=>{
        if (newPipeline)
        {
            newPipeline = false;
            const { key } = pipelines;
            const length = PIPELINE_STATES.length;
            for (let k = 0; k < length; k++)
            {
                key[k] = states[PIPELINE_STATES[k]];
            }
            key[length] = vertexShader;
            key[length + 1] = pixelShader;
            key[length + 2] = declaration;
            key[length + 3] = stride;
            pipeline = pipelines.number();
        }
        if (pipeline !== setPipeline)
        {
            setPipeline = pipeline;
            pass.setPipeline(things[pipeline]);
        }
        if (newVertex)
        {
            newVertex = false;
            for (let k = 0; k < VERTEX_WORDS; k++)
            {
                uniforms[top + k] = vertexConstants[k];
            }
            for (let k = 0; k < 4; k++)
            {
                uniforms[top + VERTEX_WORDS + k] = shift[k];
            }
            vertexAt = top * 4;
            top += UNIFORM_STEP;
        }
        if (newPixel)
        {
            newPixel = false;
            for (let k = 0; k < PIXEL_WORDS; k++)
            {
                uniforms[top + k] = pixelConstants[k];
            }
            pixelAt = top * 4;
            top += UNIFORM_STEP;
        }
        if (vertexAt !== setVertexAt)
        {
            offsets[0] = setVertexAt = vertexAt;
            pass.setBindGroup(0, things[vertexShader], offsets);
        }
        if (pixelAt !== setPixelAt)
        {
            offsets[0] = setPixelAt = pixelAt;
            pass.setBindGroup(1, things[pixelShader], offsets);
        }
        if (newGroup)
        {
            newGroup = false;
            const { key } = groups;
            key[0] = textures[0];
            key[1] = pixelShader;
            for (let k = 2; k < GROUP_WORDS; k++)
            {
                key[k] = samplers[k - 2];
            }
            group = groups.number();
        }
        if (group !== setGroup)
        {
            setGroup = group;
            pass.setBindGroup(2, things[group]);
        }
        if (buffer !== setBuffer || bufferAt !== setBufferAt)
        {
            setBuffer = buffer;
            setBufferAt = bufferAt;
            pass.setVertexBuffer(0, things[buffer], bufferAt);
        }
        if (indices !== setIndices || first * 2 !== setIndicesAt)
        {
            setIndices = indices;
            setIndicesAt = first * 2;
            pass.setIndexBuffer(things[indices], 'uint16', setIndicesAt);
        }
        pass.drawIndexed(verticesOf(type, count), 1, 0, base);
    };
    return {
        uniforms,
        /** A frame begins: nothing is set on its pass, and its uniforms start over. */
        begin(){
            setPipeline = setGroup = setBuffer = setIndices = top = 0;
            setVertexAt = setPixelAt = -1;
            newVertex = newPixel = true;
        },
        /** One run of the ring. @param {Int32Array} words @param {number} from @param {number} to */
        play(words, from, to){
            for (let at = from; at < to; at += words[at + 1] >> 2)
            {
                const [a, b] = [at + 2, at + 3];
                switch (words[at])
                {
                    case RENDER_STATE:
                        if (states[words[a]] !== words[b])
                        {
                            states[words[a]] = words[b];
                            newPipeline ||= ofPipeline[words[a]] !== 0;
                        }
                        break;
                    case TEXTURE:
                    {
                        const texture = numberOf(words[b]);
                        newGroup ||= words[a] === 0 && textures[0] !== texture;
                        textures[words[a]] = texture;
                        break;
                    }
                    case SAMPLER_STATE:
                    {
                        const state = words[a] * 16 + words[b];
                        newGroup ||= words[a] === 0 && samplers[state] !== words[at + 4];
                        samplers[state] = words[at + 4];
                        break;
                    }
                    // A pointer to the program's own floats stands before their count.
                    case VERTEX_CONSTANTS:
                        newVertex = layConstants(vertexConstants, words, at + 5, words[a] * 4,
                            words[at + 4] * 4, VERTEX_WORDS) || newVertex;
                        break;
                    case PIXEL_CONSTANTS:
                        newPixel = layConstants(pixelConstants, words, at + 5, words[a] * 4,
                            words[at + 4] * 4, PIXEL_WORDS) || newPixel;
                        break;
                    case STREAM:
                        buffer = numberOf(words[b]);
                        bufferAt = words[at + 4];
                        newPipeline ||= stride !== words[at + 5];
                        stride = words[at + 5];
                        break;
                    case INDICES:
                        indices = numberOf(words[a]);
                        break;
                    case DECLARATION:
                        declaration = numberOf(words[a]);
                        newPipeline = true;
                        break;
                    case VERTEX_SHADER:
                        vertexShader = numberOf(words[a]);
                        newPipeline = newVertex = true;
                        break;
                    case PIXEL_SHADER:
                        pixelShader = numberOf(words[a]);
                        newPipeline = newPixel = newGroup = true;
                        break;
                    case DRAW:
                        draw(words[a], words[b], words[at + 6], words[at + 7]);
                        break;
                    default:
                        throw new Error(`plain-draws: a command it does not know: ${words[at]}`);
                }
            }
        },
    };
}

/** The calls of a pass that a draw makes. */
const OF_DRAWS = /^set(?:Pipeline|BindGroup|VertexBuffer|IndexBuffer)$|^drawIndexed$/;

/**
 * In what the floor's calls differ from the engine's for the same frame, call by call: objects
 * one for one, places in buffers and arguments the same, uniforms by their bytes.
 *
 * @param {any[][]} asked  `countingPass().asked` @param {Int32Array} uniforms  the floor's
 * @param {any[]} calls  the fake GPU's log of the engine's frame
 * @returns {{ calls: number, differences: string[] }}
 */
export function differencesOf(asked, uniforms, calls){
    const engine = calls.filter(call=>OF_DRAWS.test(call.op));
    const writes = calls.filter(call=>call.op === 'writeBuffer');
    const own = Buffer.from(uniforms.buffer, uniforms.byteOffset, uniforms.byteLength);
    /**
     * The engine's uniform at `offset` of a buffer.
     * @param {any} buffer @param {number} offset @param {number} length
     */
    const written = (buffer, offset, length)=>{
        const write = writes.find(one=>one.buffer === buffer && offset >= one.bufferOffset
            && offset + length <= one.bufferOffset + one.size);
        const { bytes } = write ?? {};
        return write ? Buffer.from(bytes.buffer, bytes.byteOffset + offset - write.bufferOffset,
            length) : null;
    };
    /** @type {Map<string, Map<any, any>>} */
    const pairs = new Map();
    /**
     * Whether two names stand for each other and for nothing else.
     * @param {string} kind @param {any} mine @param {any} theirs
     */
    const paired = (kind, mine, theirs)=>{
        const [there, back] = [`${kind} there`, `${kind} back`].map(side=>
            pairs.get(side) ?? pairs.set(side, new Map()).get(side));
        if (!there?.has(mine) && !back?.has(theirs))
        {
            there?.set(mine, theirs);
            back?.set(theirs, mine);
        }
        return there?.get(mine) === theirs && back?.get(theirs) === mine;
    };
    /** @param {any[]} mine @param {any} theirs */
    const same = ([op, a, b, c], theirs)=>{
        switch (op === theirs.op ? op : '')
        {
            case 'setPipeline':
                return paired(op, a, theirs.pipeline);
            case 'setBindGroup':
            {
                if (a !== theirs.index || !paired(`${op} ${a}`, b, theirs.group))
                {
                    return false;
                }
                if (c === undefined)
                {
                    return !theirs.offsets?.length;
                }
                const length = (a === 0 ? VERTEX_WORDS + 4 : PIXEL_WORDS) * 4;
                return !!written(theirs.resolved[0].buffer, theirs.offsets[0], length)
                    ?.equals(own.subarray(c, c + length));
            }
            case 'setVertexBuffer':
                return paired('buffer', a, theirs.buffer) && b === theirs.offset
                    && c === theirs.slot;
            case 'setIndexBuffer':
                return paired('buffer', a, theirs.buffer) && b === theirs.offset
                    && c === theirs.format;
            case 'drawIndexed':
                return theirs.args.every((/** @type {number} */ one, /** @type {number} */ k)=>
                    one === a[k]);
            default:
                return false;
        }
    };
    const differences = [];
    for (let k = 0; k < Math.max(asked.length, engine.length); k++)
    {
        if (!asked[k] || !engine[k] || !same(asked[k], engine[k]))
        {
            differences.push(`call ${k}: ${JSON.stringify(asked[k])}, the engine ${
                engine[k]?.op ?? 'none'}`);
        }
    }
    return { calls: engine.length, differences };
}
