/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device's contexts hold bound where the device only records, kept in Rust by numbers
 * (`bindings-rust`), with the methods a device answers of it (`pipeline.fixture.js` the reference),
 * and the ring's records taken by one walk. An object has its number, and a row, from its first
 * binding until it is gone and bound nowhere.
 */

import { commandWord, placedRecords, walkWords, wordBase } from '../d3d8/commands.js';
import { ByteWindow } from '../internal/guest-span.js';
import { SpanWords } from '../internal/span-words.js';
import { loseToRoom } from '../internal/lost-rooms.js';
import { reachOf } from '../remote/ring-walk.js';
import { countsSet, leftUnbound } from './binding.js';
import { KEEPS_ALL, KEEPS_RASTERIZER, createBindings } from './bindings-rust/bindings.js';
import { D3D10_COMMANDS } from './commands.js';
import {
    D3D10_DEFAULTS, D3D10_LIMITS, D3D11_DSV_FLAG, D3D11_KEEP_RENDER_TARGETS_AND_DEPTH_STENCIL,
    D3D11_KEEP_UNORDERED_ACCESS_VIEWS, D3D11_LIMITS, DXGI_FORMAT,
} from './constants.js';
import { isPast, pastSlots } from './slot-calls.js';
import { levelExtent } from './validity.js';

/** A row's flags (`lib.rs`). */
const ROW = { RANGE: 1, VOLUME: 2, STENCIL: 4, KEEPS_DEPTH: 8, KEEPS_STENCIL: 16 };
/** What a walk says it bound otherwise. */
const SAID = /** @type {[number, string][]} */ ([
    [1, 'a shader resource of a resource bound as a target is set as none, as the runtime forces'
        + ' it to'],
    [2, 'a shader resource bound as a target is unbound from the shader stages, as the runtime'
        + ' does']]);
/** The stages' prefixes, in the block's order. */
const STAGES = /** @type {const} */ (['VS', 'HS', 'DS', 'GS', 'PS', 'CS']);
/** The constants a shader reads of one buffer at the most, and of how many a window is made. */
const WHOLE = 4096;
const WINDOW = 16;
const UAV_SLOTS = D3D11_LIMITS.UNORDERED_ACCESS_SLOTS_1;
const TARGET_SLOTS = D3D10_LIMITS.SIMULTANEOUS_RENDER_TARGETS;
const AREAS = D3D10_LIMITS.VIEWPORT_AND_SCISSOR_SLOTS;
const UNMAP = D3D10_COMMANDS.commandSlot('Buffer.Unmap');
const NO_BYTES = new Uint8Array(0);
/** What a record apart is refused to, and what its objects are where they are only counted. */
const NONE = ()=>null;
/** A record's words before its arguments. */
const ARGS = 2;

/** What tells resources apart in the rows of their views: no reference, and no object's number.
 * @type {WeakMap<object, number>} */
const RESOURCES = new WeakMap();
let resources = 0;

/** A number as the words it is kept in, and back: no view of a block is made for it. */
const DOUBLE = new Float64Array(1);
const FLOAT = new Float32Array(DOUBLE.buffer);
const WORDS = new Uint32Array(DOUBLE.buffer);
/** @param {Uint32Array} block @param {number} at @param {number} value */
const putNumber = (block, at, value)=>{
    DOUBLE[0] = value;
    block[at] = WORDS[0];
    block[at + 1] = WORDS[1];
};
/** @param {Uint32Array} block @param {number} at */
const numberAt = (block, at)=>{
    WORDS[0] = block[at];
    WORDS[1] = block[at + 1];
    return DOUBLE[0];
};

/** @param {Uint32Array} block @param {number} at @param {number} value */
const keepFloat = (block, at, value)=>{
    FLOAT[0] = value;
    block[at] = WORDS[0];
};

const addRef = (/** @type {any} */ object)=>object.addRef();
const release = (/** @type {any} */ object)=>object.release();

/** What a context is made with where nothing is said. */
const PLAIN = /** @type {{ keepsBound?: boolean, uavSlots?: number }} */ (Object.freeze({}));

/** @param {ArrayLike<number>} first @param {ArrayLike<number>} count */
const areWindows = (first, count)=>{
    for (let index = 0; index < first.length; index++)
    {
        if (first[index] % WINDOW !== 0 || count[index] % WINDOW !== 0 || count[index] > WHOLE)
        {
            return false;
        }
    }
    return true;
};

/**
 * A device's objects by number, and the contexts that bind them.
 *
 * @param {import('../../../system/slot-rows.js').Run} run
 * @param {(detail: string) => void} diverge
 * @param {typeof D3D10_COMMANDS} [commands]  the ring's calls
 */
export function createBound(run, diverge, commands = D3D10_COMMANDS){
    const bindings = createBindings(run);
    const { layout: l, calls, head, at: headAt } = bindings;
    /** Every block there is: the contexts', those of the states one was swapped from, and the
     * copies command lists start from. @type {Uint32Array[]} */
    const blocks = [];
    /** Where a run's records lie, and whether that is the memory a walk is in. */
    /** @type {{ words: Int32Array, at: number }} */
    const lie = { words: new Int32Array(0), at: 0 };
    const reaches = reachOf(/** @type {any} */ ({ words: head, at: headAt }), l.KEEPS);
    /** The room of a run's that lie apart or elsewhere, and what reads them there. */
    let records = bindings.placed(1 << 10);
    const near = new SpanWords();
    /**
     * The records where the walk reaches them, told in `lie`: where the program's routines wrote
     * them, in every run whose ring lies together.
     *
     * @param {import('../internal/guest-span.js').ByteSource} ring
     * @param {number} from @param {number} to
     */
    const lay = (ring, from, to)=>{
        if (placedRecords(ring, to, lie) && reaches(lie.words.buffer))
        {
            lie.at += from / 4;
            return;
        }
        const count = to - from >>> 2;
        if (count > records.length)
        {
            bindings.give(records);
            records = bindings.placed(Math.max(count, records.length * 2));
        }
        const all = walkWords(ring, near);
        const base = wordBase(ring) + from / 4;
        for (let index = 0; index < count; index++)
        {
            records[index] = commandWord(all, base + index);
        }
        lie.words = new Int32Array(records.buffer); // cold: a ring that lies apart.
        lie.at = records.byteOffset / 4;
    };
    /** An update's bytes, where the ring has them, and where in it the run begins. */
    let laidFrom = 0;
    const part = new ByteWindow(NO_BYTES, 0, 0);
    /** By number. @type {any[]} */
    const objects = [null];
    /** Numbers of none. @type {number[]} */
    const spare = [];
    /** Those of objects gone that a slot names yet. @type {Set<number>} */
    const gone = new Set();
    /** How many of those there may be before they are looked through again. */
    let most = 16;

    const holdsOf = (/** @type {number} */ number)=>bindings.rows[number * l.ROW + l.HOLDS];
    /** Whether any block names it. @param {number} number */
    const named = number=>{
        for (let index = 0; index < blocks.length; index++)
        {
            if (calls.has(blocks[index].byteOffset / 4, number) !== 0)
            {
                return true;
            }
        }
        return false;
    };
    /** A block that is over. @param {Uint32Array} block */
    const end = block=>{
        blocks[blocks.indexOf(block)] = blocks[blocks.length - 1];
        blocks.pop();
        bindings.give(block);
    };
    /** @param {number} number */
    const forget = number=>{
        const object = objects[number];
        object.boundHere = object.bound;
        object.boundIn = null;
        object.boundAs = 0;
        objects[number] = null;
        gone.delete(number); // cold: an object's end.
        spare.push(number);
    };
    /** Nobody has a reference and nothing holds it: a slot of Direct3D 10's may name it yet, and
     * sees it again where a view hands it out. @param {any} object */
    const wentGone = object=>{
        const number = object.boundAs;
        bindings.rows[number * l.ROW + l.LIVE] = 0;
        if (named(number))
        {
            gone.add(number);
            return;
        }
        forget(number);
    };
    /** @param {any} object */
    const cameBack = object=>{
        bindings.rows[object.boundAs * l.ROW + l.LIVE] = 1;
    };
    /** @param {number} number */
    const forgetUnnamed = number=>void (named(number) || forget(number));
    const here = { holdsOf, gone: wentGone, again: cameBack };
    /** Those gone and named no more, before a call's objects are numbered and never among them. */
    const sweep = ()=>{
        if (spare.length > 0 || gone.size < most)
        {
            return;
        }
        gone.forEach(forgetUnnamed);
        most = gone.size * 2 + 16;
    };
    /** @param {any} view @param {number} at  its row */
    const viewRow = (view, at)=>{
        const { resource, range, dimensionName } = view;
        const { rows } = bindings;
        let identity = RESOURCES.get(resource);
        if (identity === undefined)
        {
            identity = ++resources;
            RESOURCES.set(resource, identity);
        }
        /** @type {{ desc?: any }} */
        const held = {};
        view.GetDesc?.(held);
        const { Format = 0, Flags = 0 } = held.desc ?? {};
        rows[at + l.RESOURCE] = identity;
        rows[at + l.MIP] = range?.mip ?? 0;
        rows[at + l.LEVELS] = range?.levels ?? 0;
        rows[at + l.FIRST] = range?.first ?? 0;
        rows[at + l.COUNT] = range?.count ?? 0;
        rows[at + l.FLAGS] = (range ? ROW.RANGE : 0)
            | (dimensionName === 'TEXTURE3D' ? ROW.VOLUME : 0)
            | (Format === DXGI_FORMAT.X24_TYPELESS_G8_UINT
                || Format === DXGI_FORMAT.X32_TYPELESS_G8X24_UINT ? ROW.STENCIL : 0)
            | (Flags & D3D11_DSV_FLAG.READ_ONLY_DEPTH ? ROW.KEEPS_DEPTH : 0)
            | (Flags & D3D11_DSV_FLAG.READ_ONLY_STENCIL ? ROW.KEEPS_STENCIL : 0);
        rows[at + l.WIDTH] = levelExtent(resource.desc?.Width ?? 1, range?.mip ?? 0);
        rows[at + l.HEIGHT] = levelExtent(resource.desc?.Height ?? 1, range?.mip ?? 0);
        rows[at + l.SAMPLES] = resource.desc?.SampleDesc?.Count ?? 1;
    };
    /** @param {any} object */
    const take = object=>{
        const number = spare.pop() ?? objects.length;
        if (number >= bindings.count)
        {
            bindings.grow();
        }
        const at = number * l.ROW;
        bindings.rows.fill(0, at, at + l.ROW);
        bindings.rows[at + l.LIVE] = object.refCount > 0 ? 1 : 0;
        object.resource && viewRow(object, at);
        objects[number] = object;
        object.boundAs = number;
        object.boundIn = here;
        object.refCount > 0 || gone.add(number);
        return number;
    };
    /** An object's number, 0 for none. @param {any} object */
    const numberOf = object=>{
        if (!object)
        {
            return 0;
        }
        const number = object.boundAs;
        if (number !== 0 && objects[number] === object)
        {
            return number;
        }
        if (object.boundIn)
        {
            diverge('an object of another device is bound as none');
            return 0;
        }
        return take(object);
    };

    /** What the last call or walk let go of and said, told. */
    const settle = ()=>{
        // One at a time off the list: what an object is told may end in another binding dropped.
        while (head[l.LOOSE] > 0)
        {
            const number = head[l.LOOSE_LIST + --head[l.LOOSE]];
            const at = number * l.ROW;
            bindings.rows[at + l.LISTED_LOOSE] = 0;
            const object = bindings.rows[at + l.HOLDS] === 0 ? objects[number] : null;
            object && leftUnbound(object);
        }
        const said = head[l.SAID];
        if (said !== 0)
        {
            head[l.SAID] = 0;
            for (let index = 0; index < SAID.length; index++)
            {
                said & SAID[index][0] && diverge(SAID[index][1]);
            }
        }
    };
    const tellPast = ()=>{
        for (let word = 0; word < 4; word++)
        {
            for (let bits = head[l.PAST + word]; bits !== 0; bits &= bits - 1)
            {
                diverge(pastSlots(commands.commandName(word * 32 + 31
                    - Math.clz32(bits & -bits))));
            }
            head[l.PAST + word] = 0;
        }
    };

    /**
     * The objects of a call, as numbers where the calls read them: where that is. With `slots`, all
     * of a kind's, none but those from `start` on.
     *
     * @param {ArrayLike<any> | null | undefined} values @param {number} count
     * @param {number} [start] @param {number} [slots]
     */
    const listed = (values, count, start = 0, slots = count)=>{
        sweep();
        bindings.room(slots + 1);
        const { named: list } = bindings;
        slots === count || list.fill(0, 0, slots);
        for (let index = 0; index < count; index++)
        {
            list[start + index] = numberOf(values?.[index]);
        }
        return list.byteOffset / 4;
    };

    /** What is counted is the device's, whichever block its context is on.
     * @param {Uint32Array} from @param {Uint32Array} to */
    const countOn = (from, to)=>calls.copy(from.byteOffset / 4 + l.TOTALS,
        to.byteOffset / 4 + l.TOTALS, l.BLOCK - l.TOTALS);
    /** @param {Uint32Array} [from]  what it is a copy of, and not its counts; fresh without */
    const another = from=>{
        const made = bindings.context();
        from && calls.copy(from.byteOffset / 4, made.byteOffset / 4, l.TOTALS);
        blocks.push(made);
        return made;
    };
    /** Every object a block binds, once for each place: a list, as one told may bind or drop
     * others. @param {Uint32Array} of */
    const boundBy = of=>{
        bindings.room(l.BLOCK);
        const count = calls.names(of.byteOffset / 4, bindings.named.byteOffset / 4);
        const all = [];
        for (let index = 0; index < count; index++)
        {
            all.push(objects[bindings.named[index]]);
        }
        return all; // cold: a command list's start, made or dropped.
    };

    /**
     * A context's bindings and the methods over them, as `createPipelineState`'s.
     *
     * @param {{ keepsBound?: boolean, uavSlots?: number }} [services]
     */
    const context = (services = PLAIN)=>{
        const keeps = services.keepsBound ? KEEPS_ALL : KEEPS_RASTERIZER;
        const uavSlots = services.uavSlots ?? D3D11_LIMITS.UNORDERED_ACCESS_SLOTS;
        let block = another();
        /** The block's word, what is bound held as this context holds it. */
        const on = ()=>{
            head[l.KEEPS] = keeps;
            return block.byteOffset / 4;
        };
        /** @param {number} place  in the block @param {any} object */
        const bindOne = (place, object)=>{
            sweep();
            bindings.named[0] = numberOf(object);
            calls.bind(headAt, on() + place, 1, bindings.named.byteOffset / 4);
            settle();
        };
        /** @param {number} place @param {ArrayLike<any>} values */
        const bindRun = (place, values)=>{
            calls.bind(headAt, on() + place, values.length, listed(values, values.length));
            settle();
        };
        /** All of a kind's places given anew, the values from `start`. @param {number} place
         * @param {number} slots @param {ArrayLike<any>} values @param {number} start */
        const bindWhole = (place, slots, values, start)=>{
            calls.bind(headAt, on() + place, slots, listed(values, values.length, start, slots));
            settle();
        };
        /** What a slot holds, where it is there still. @param {number} place */
        const boundAt = place=>{
            const object = objects[block[place]];
            return object && (object.refCount > 0 || object.bound > 0) ? object : null;
        };
        /** With a reference for who asked. @param {number} place */
        const handed = place=>{
            const object = boundAt(place);
            object?.addRef();
            return object;
        };
        /** @param {number} place @param {number} slots @param {number} start
         * @param {number} count */
        const handedRun = (place, slots, start, count)=>{
            const all = [];
            for (let index = 0; index < count; index++)
            {
                all.push(start + index < slots ? handed(place + start + index) : null);
            }
            return all; // cold: a getter.
        };
        /** @param {number} place @param {number} slots @param {number} start
         * @param {number} count */
        const wordsAt = (place, slots, start, count)=>{
            const all = [];
            for (let index = 0; index < count; index++)
            {
                all.push(start + index < slots ? block[place + start + index] : 0);
            }
            return all; // cold: a getter.
        };
        /** Whether a setter's run lies past its slots, which is said, and the call does nothing.
         * @param {string} name @param {number} slots @param {number} start
         * @param {ArrayLike<any> | null | undefined} values */
        const past = (name, slots, start, values)=>{
            const over = isPast(start, values?.length ?? 0, slots);
            over && diverge(pastSlots(name));
            return over;
        };
        /** @param {typeof STAGES[number]} prefix @param {number} index */
        const stageMethods = (prefix, index)=>{
            const from = index * l.STAGE;
            const buffers = D3D10_LIMITS.CONSTANT_BUFFER_SLOTS;
            const views = D3D10_LIMITS.SHADER_RESOURCE_SLOTS;
            const samplers = D3D10_LIMITS.SAMPLER_SLOTS;
            const setBuffers = `${prefix}SetConstantBuffers`;
            const setResources = `${prefix}SetShaderResources`;
            const setSamplers = `${prefix}SetSamplers`;
            // cold: a context made.
            return {
                /** @param {any} shader */
                [`${prefix}SetShader`]: shader=>bindOne(from + l.SHADER, shader),
                /** @param {{ shader?: any }} out */
                [`${prefix}GetShader`](out){
                    out.shader = handed(from + l.SHADER);
                },
                /** @param {number} start @param {readonly any[]} values
                 * @param {readonly number[] | null} [first]
                 * @param {readonly number[] | null} [count] */
                [setBuffers](start, values, first = null, count = null){
                    if ((first === null) !== (count === null)
                        || (first !== null && count !== null && !areWindows(first, count))
                        || past(setBuffers, buffers, start, values))
                    {
                        return;
                    }
                    for (let one = 0; one < values.length; one++)
                    {
                        block[from + l.WINDOW_FIRST + start + one] = first?.[one] ?? 0;
                        block[from + l.WINDOW_COUNT + start + one] = count?.[one] ?? WHOLE;
                    }
                    bindRun(from + l.BUFFERS + start, values);
                },
                /** @param {number} start @param {number} count
                 * @param {{ buffers?: any[], first?: number[], count?: number[] }} out */
                [`${prefix}GetConstantBuffers`](start, count, out){
                    out.buffers = handedRun(from + l.BUFFERS, buffers, start, count);
                    const there = Math.max(0, Math.min(count, buffers - start));
                    out.first = wordsAt(from + l.WINDOW_FIRST, buffers, start, there);
                    out.count = wordsAt(from + l.WINDOW_COUNT, buffers, start, there);
                },
                /** @param {number} start @param {readonly any[]} values */
                [setResources](start, values){
                    if (values && !past(setResources, views, start, values))
                    {
                        calls.bind_views(headAt, on(), on() + from + l.RESOURCES + start,
                            values.length, listed(values, values.length));
                        settle();
                    }
                },
                /** @param {number} start @param {number} count @param {{ views?: any[] }} out */
                [`${prefix}GetShaderResources`](start, count, out){
                    out.views = handedRun(from + l.RESOURCES, views, start, count);
                },
                /** @param {number} start @param {readonly any[]} values */
                [setSamplers](start, values){
                    past(setSamplers, samplers, start, values)
                        || bindRun(from + l.SAMPLERS + start, values);
                },
                /** @param {number} start @param {number} count @param {{ samplers?: any[] }} out */
                [`${prefix}GetSamplers`](start, count, out){
                    out.samplers = handedRun(from + l.SAMPLERS, samplers, start, count);
                },
            };
        };
        /** @param {readonly any[]} views @param {any} depth */
        const setTargets = (views, depth)=>{
            const list = listed(views, views.length);
            calls.bind_targets(headAt, on(), views.length, numberOf(depth), list);
            settle();
        };

        const methods = {
            // cold: a context made.
            ...Object.assign({}, ...STAGES.map(stageMethods)),
            /** @param {any} layout */
            IASetInputLayout: layout=>bindOne(l.LAYOUT, layout),
            /** @param {{ layout?: any }} out */
            IAGetInputLayout(out){
                out.layout = handed(l.LAYOUT);
            },
            /** @param {number} start @param {readonly any[]} buffers
             * @param {ArrayLike<number>} strides
             * @param {ArrayLike<number>} offsets */
            IASetVertexBuffers(start, buffers, strides, offsets){
                if (past('IASetVertexBuffers', D3D11_LIMITS.VERTEX_INPUT_SLOTS, start, buffers))
                {
                    return;
                }
                for (let index = 0; index < (strides?.length ?? 0); index++)
                {
                    block[l.STRIDES + start + index] = strides[index];
                }
                for (let index = 0; index < (offsets?.length ?? 0); index++)
                {
                    block[l.OFFSETS + start + index] = offsets[index];
                }
                bindRun(l.VERTICES + start, buffers);
            },
            /** @param {number} start @param {number} count
             * @param {{ buffers?: any[], strides?: number[], offsets?: number[] }} out */
            IAGetVertexBuffers(start, count, out){
                const slots = D3D11_LIMITS.VERTEX_INPUT_SLOTS;
                out.buffers = handedRun(l.VERTICES, slots, start, count);
                out.strides = wordsAt(l.STRIDES, slots, start, count);
                out.offsets = wordsAt(l.OFFSETS, slots, start, count);
            },
            /** @param {any} buffer @param {number} format @param {number} offset */
            IASetIndexBuffer(buffer, format, offset){
                block[l.INDEX_FORMAT] = format;
                block[l.INDEX_OFFSET] = offset;
                bindOne(l.INDICES, buffer);
            },
            /** @param {{ buffer?: any, format?: number, offset?: number }} out */
            IAGetIndexBuffer(out){
                out.buffer = handed(l.INDICES);
                out.format = block[l.INDEX_FORMAT];
                out.offset = block[l.INDEX_OFFSET];
            },
            /** @param {number} topology */
            IASetPrimitiveTopology(topology){
                block[l.TOPOLOGY] = topology;
            },
            /** @param {{ topology?: number }} out */
            IAGetPrimitiveTopology(out){
                out.topology = block[l.TOPOLOGY];
            },
            /** @param {any} state */
            RSSetState(state){
                calls.bind_rasterizer(headAt, on(), numberOf(state));
                settle();
            },
            /** @param {{ state?: any }} out */
            RSGetState(out){
                out.state = handed(l.RASTERIZER);
            },
            /** @param {readonly any[]} viewports */
            RSSetViewports(viewports){
                if (past('RSSetViewports', AREAS, 0, viewports))
                {
                    return;
                }
                const count = viewports?.length ?? 0;
                block[l.VIEWPORT_COUNT] = count;
                for (let index = 0; index < count; index++)
                {
                    const one = viewports[index];
                    const at = l.VIEWPORTS + index * 12;
                    putNumber(block, at, one.TopLeftX);
                    putNumber(block, at + 2, one.TopLeftY);
                    putNumber(block, at + 4, one.Width);
                    putNumber(block, at + 6, one.Height);
                    putNumber(block, at + 8, one.MinDepth);
                    putNumber(block, at + 10, one.MaxDepth);
                }
            },
            /** @param {{ count?: number, viewports?: any[] }} out */
            RSGetViewports(out){
                const count = block[l.VIEWPORT_COUNT];
                const viewports = [];
                for (let index = 0; index < count; index++)
                {
                    const at = l.VIEWPORTS + index * 12;
                    viewports.push({ TopLeftX: numberAt(block, at),
                        TopLeftY: numberAt(block, at + 2), Width: numberAt(block, at + 4),
                        Height: numberAt(block, at + 6), MinDepth: numberAt(block, at + 8),
                        MaxDepth: numberAt(block, at + 10) });
                }
                out.count = count;
                out.viewports = viewports;
            },
            /** @param {readonly any[]} rects */
            RSSetScissorRects(rects){
                if (past('RSSetScissorRects', AREAS, 0, rects))
                {
                    return;
                }
                const count = rects?.length ?? 0;
                block[l.SCISSOR_COUNT] = count;
                for (let index = 0; index < count; index++)
                {
                    const at = l.SCISSORS + index * 4;
                    block[at] = rects[index].left;
                    block[at + 1] = rects[index].top;
                    block[at + 2] = rects[index].right;
                    block[at + 3] = rects[index].bottom;
                }
            },
            /** @param {{ count?: number, rects?: any[] }} out */
            RSGetScissorRects(out){
                const count = block[l.SCISSOR_COUNT];
                const rects = [];
                for (let index = 0; index < count; index++)
                {
                    const at = l.SCISSORS + index * 4;
                    rects.push({ left: block[at] | 0, top: block[at + 1] | 0,
                        right: block[at + 2] | 0, bottom: block[at + 3] | 0 });
                }
                out.count = count;
                out.rects = rects;
            },
            /** @param {readonly any[]} views @param {any} depth */
            OMSetRenderTargets(views, depth){
                past('OMSetRenderTargets', TARGET_SLOTS, 0, views)
                    || setTargets(views ?? [], depth);
            },
            /** @param {number} count @param {{ views?: any[], depthStencilView?: any }} out */
            OMGetRenderTargets(count, out){
                out.views = handedRun(l.TARGETS, TARGET_SLOTS, 0, count);
                out.depthStencilView = handed(l.DEPTH);
            },
            /**
             * @param {number} targetCount @param {readonly any[]} targets @param {any} depth
             * @param {number} start @param {number} viewCount @param {readonly any[]} views
             * @param {readonly number[]} counts
             */
            OMSetRenderTargetsAndUnorderedAccessViews(targetCount, targets, depth, start, viewCount,
                views, counts)
            {
                const keepTargets = targetCount === D3D11_KEEP_RENDER_TARGETS_AND_DEPTH_STENCIL;
                const keepViews = viewCount === D3D11_KEEP_UNORDERED_ACCESS_VIEWS;
                if (!keepViews && (start + viewCount > uavSlots
                    || (!keepTargets && viewCount > 0 && start < targetCount)))
                {
                    diverge('OMSetRenderTargetsAndUnorderedAccessViews with views over the targets'
                        + ' or past the slots is ignored');
                    return;
                }
                if (!keepTargets && past('OMSetRenderTargetsAndUnorderedAccessViews', TARGET_SLOTS,
                    0, targets))
                {
                    return;
                }
                keepTargets || setTargets(targets ?? [], depth);
                if (!keepViews)
                {
                    bindWhole(l.PIXEL_VIEWS, UAV_SLOTS, views ?? [], start);
                    countsSet(views, counts);
                }
            },
            /** @param {number} targetCount @param {number} start @param {number} viewCount
             * @param {{ views?: any[], depthStencilView?: any, unordered?: any[] }} out */
            OMGetRenderTargetsAndUnorderedAccessViews(targetCount, start, viewCount, out){
                out.views = handedRun(l.TARGETS, TARGET_SLOTS, 0, targetCount);
                out.depthStencilView = handed(l.DEPTH);
                out.unordered = handedRun(l.PIXEL_VIEWS, UAV_SLOTS, start, viewCount);
            },
            /** @param {any} state @param {ArrayLike<number> | null} factor @param {number} mask */
            OMSetBlendState(state, factor, mask){
                for (let index = 0; index < 4; index++)
                {
                    keepFloat(block, l.FACTOR + index,
                        (factor ?? D3D10_DEFAULTS.BLEND_FACTOR)[index]);
                }
                block[l.SAMPLE_MASK] = mask;
                bindOne(l.BLEND, state);
            },
            /** @param {{ state?: any, blendFactor?: number[], sampleMask?: number }} out */
            OMGetBlendState(out){
                out.state = handed(l.BLEND);
                const factor = [];
                for (let index = 0; index < 4; index++)
                {
                    WORDS[0] = block[l.FACTOR + index];
                    factor.push(FLOAT[0]);
                }
                out.blendFactor = factor;
                out.sampleMask = block[l.SAMPLE_MASK];
            },
            /** @param {any} state @param {number} reference */
            OMSetDepthStencilState(state, reference){
                block[l.STENCIL_REF] = reference;
                bindOne(l.DEPTH_STATE, state);
            },
            /** @param {{ state?: any, stencilRef?: number }} out */
            OMGetDepthStencilState(out){
                out.state = handed(l.DEPTH_STATE);
                out.stencilRef = block[l.STENCIL_REF];
            },
            /** @param {number} start @param {readonly any[]} views
             * @param {readonly number[]} counts */
            CSSetUnorderedAccessViews(start, views, counts){
                if (start + (views?.length ?? 0) > uavSlots)
                {
                    diverge('CSSetUnorderedAccessViews past the slots is ignored');
                    return;
                }
                bindRun(l.COMPUTE_VIEWS + start, views ?? []);
                countsSet(views, counts);
            },
            /** @param {number} start @param {number} count @param {{ views?: any[] }} out */
            CSGetUnorderedAccessViews(start, count, out){
                out.views = handedRun(l.COMPUTE_VIEWS, UAV_SLOTS, start, count);
            },
            /** @param {readonly any[]} buffers */
            SOSetTargets(buffers){
                if (past('SOSetTargets', D3D10_LIMITS.SO_BUFFER_SLOTS, 0, buffers))
                {
                    return;
                }
                bindWhole(l.STREAMED, D3D10_LIMITS.SO_BUFFER_SLOTS, buffers ?? [], 0);
            },
            /** Where a buffer's writing goes on from is the GPU's to know: ~0, and zero for none.
             * @param {number} count @param {{ buffers?: any[], offsets?: number[] }} out */
            SOGetTargets(count, out){
                const slots = D3D10_LIMITS.SO_BUFFER_SLOTS;
                out.buffers = handedRun(l.STREAMED, slots, 0, count);
                const offsets = [];
                for (let index = 0; index < Math.min(count, slots); index++)
                {
                    offsets.push(block[l.STREAMED + index] ? 0xffffffff : 0);
                }
                out.offsets = offsets;
            },
            /** @param {any} predicate @param {boolean} value */
            SetPredication(predicate, value){
                predicate && diverge('predication is recorded and never consulted: every draw'
                    + ' runs');
                block[l.PREDICATE_VALUE] = value ? 1 : 0;
                bindOne(l.PREDICATE, predicate);
            },
            /** @param {{ predicate?: any, value?: boolean }} out */
            GetPredication(out){
                out.predicate = handed(l.PREDICATE);
                out.value = block[l.PREDICATE_VALUE] !== 0;
            },
        };

        /** A block's bindings let go of, and it with them. @param {Uint32Array} kept */
        const letGo = kept=>{
            on();
            calls.hold_all(headAt, kept.byteOffset / 4, 0);
            end(kept);
            settle();
        };

        /**
         * A record that is the host's too, made: a buffer's unmap or its update.
         *
         * @param {any} device @param {number} word  where it lies @param {any} object
         */
        const hostMakes = (device, word, object)=>{
            const { words } = lie;
            const args = word - words.byteOffset / 4 + ARGS;
            try
            {
                if (words[args - ARGS] === UNMAP)
                {
                    object?.UnmapStorage(words[args + 1] >>> 0, words[args + 2]);
                    return;
                }
                part.from = (args + 4 - lie.at) * 4 + laidFrom;
                part.length = words[args + 3] >>> 0;
                device.UpdateSubresource(object, 0, null, part, words[args + 1] >>> 0,
                    words[args + 2] >>> 0);
            }
            catch (e){
                loseToRoom(e);
            }
        };
        /**
         * The one record a walk stands before, made by the command set where that has it.
         *
         * @param {any} device @param {import('../internal/guest-span.js').ByteSource} ring
         * @param {readonly any[]} names @param {number} at @param {number} from
         * @param {number} start @param {number} last
         * @returns {number} its words, 0 for none
         */
        const apart = (device, ring, names, at, from, start, last)=>{
            // cold: a call the walk has not.
            const length = lie.words[at - lie.words.byteOffset / 4 + 1] >>> 2;
            if (length < ARGS || length > last - at)
            {
                return 0;
            }
            const first = from + (at - start) * 4;
            // cold: as above.
            const record = ring.subarray(first, first + length * 4);
            const count = commands.commandObjects(record, NONE).length;
            const taken = head[l.TAKEN];
            if (commands.runCommands(device, record, names.slice(taken, taken + count),
                NONE) === 0)
            {
                return 0;
            }
            head[l.TAKEN] = taken + count;
            head[l.MADE]++;
            return length;
        };

        // cold: a context made.
        return {
            methods,
            /**
             * A run of the ring's records: what they bind is bound, what they draw is counted, and
             * what is another's to do is done after, in their order.
             *
             * @param {any} device @param {import('../internal/guest-span.js').ByteSource} ring
             * @param {readonly any[]} names  the objects they name, in order
             * @param {number} [from] @param {number} [to]  in bytes
             * @returns {number} how many calls they are
             */
            take(device, ring, names, from = 0, to = ring.byteLength){
                lay(ring, from, to);
                laidFrom = from;
                part.source = ring;
                const { words } = lie;
                listed(names, names.length);
                head[l.TAKEN] = head[l.MADE] = 0;
                const start = words.byteOffset / 4 + lie.at;
                const last = start + (to - from >>> 2);
                for (let at = start; at < last;)
                {
                    const was = at;
                    const stood = calls.walk(headAt, on(), at, last) >>> 0;
                    const count = head[l.HOSTS];
                    head[l.HOSTS] = 0;
                    for (let index = 0; index < count; index++)
                    {
                        hostMakes(device, head[l.HOST_LIST + index * 2],
                            objects[head[l.HOST_LIST + index * 2 + 1]]);
                    }
                    settle();
                    at = stood;
                    if (at < last)
                    {
                        // It stopped for want of room in its lists, or before what it has not.
                        at += stood === was ? apart(device, ring, names, at, from, start, last) : 0;
                        if (at === was)
                        {
                            diverge('a record of the ring no call is of ends its run');
                            break;
                        }
                    }
                }
                part.source = NO_BYTES;
                tellPast();
                return head[l.MADE];
            },
            /** A draw the host was asked for, counted. @param {number} count
             * @param {number} instances */
            drawn: (count, instances)=>calls.drawn(headAt, on(), count, instances),
            /** @returns {import('./queries.js').DrawTotals} */
            totals(){
                // cold: a query begun or ended.
                return { iaVertices: numberAt(block, l.TOTALS),
                    iaPrimitives: numberAt(block, l.TOTALS + 2),
                    vsInvocations: numberAt(block, l.TOTALS + 4),
                    psInvocations: numberAt(block, l.TOTALS + 6),
                    samples: numberAt(block, l.TOTALS + 8) };
            },
            clear(){
                calls.hold_all(headAt, on(), 0);
                calls.fresh(on());
                settle();
            },
            /** @param {Uint32Array | null} next @returns {Uint32Array} */
            exchange(next){
                const previous = block;
                block = next ?? another();
                countOn(previous, block);
                return previous;
            },
            letGo,
            /** A copy of what is bound, a reference taken of each object: what a command list
             * starts from. @returns {Uint32Array} */
            copy(){
                const copied = another(block);
                boundBy(copied).forEach(addRef);
                return copied;
            },
            /** @param {Uint32Array} copied  what `copy` gave, its references with it */
            dropCopy(copied){
                const held = boundBy(copied);
                end(copied);
                held.forEach(release);
            },
            /** @param {Uint32Array} copied  bound in the place of what is, and still the list's */
            restore(copied){
                const previous = block;
                block = another(copied);
                countOn(previous, block);
                calls.hold_all(headAt, on(), 1);
                letGo(previous);
            },
            /** The context is gone. */
            dispose(){
                letGo(block);
            },
        };
    };

    return {
        context,
        /** The device is gone: no object is one of its own any more. */
        dispose(){
            objects.forEach((object, number)=>object && forget(number));
            bindings.dispose();
        },
    };
}

/**
 * All a context has bound, as its getters answer it, set on what keeps its bindings itself: a
 * command list's start told to the core that draws.
 *
 * cold: a command list that began with bindings, where it is drawn.
 *
 * @param {Record<string, any>} from @param {any} to  the methods of each
 */
export function bindAll(from, to){
    /** @type {any[]} */
    const held = [];
    /** What a getter hands out, a reference with it. @param {string} name
     * @param {...number} args @returns {Record<string, any>} */
    const asked = (name, ...args)=>{
        const out = {};
        from[name](...args, out);
        // cold: as the whole is.
        held.push(...Object.values(out).flat().filter(one=>typeof one?.release === 'function'));
        return out;
    };
    for (const name of STAGES)
    {
        to[`${name}SetShader`](asked(`${name}GetShader`).shader);
        const constants = asked(`${name}GetConstantBuffers`, 0,
            D3D10_LIMITS.CONSTANT_BUFFER_SLOTS);
        to[`${name}SetConstantBuffers`](0, constants.buffers, constants.first, constants.count);
        to[`${name}SetSamplers`](0, asked(`${name}GetSamplers`, 0,
            D3D10_LIMITS.SAMPLER_SLOTS).samplers);
    }
    to.IASetInputLayout(asked('IAGetInputLayout').layout);
    const vertices = asked('IAGetVertexBuffers', 0, D3D11_LIMITS.VERTEX_INPUT_SLOTS);
    to.IASetVertexBuffers(0, vertices.buffers, vertices.strides, vertices.offsets);
    const indices = asked('IAGetIndexBuffer');
    to.IASetIndexBuffer(indices.buffer, indices.format, indices.offset);
    to.IASetPrimitiveTopology(asked('IAGetPrimitiveTopology').topology);
    to.RSSetState(asked('RSGetState').state);
    to.RSSetViewports(asked('RSGetViewports').viewports);
    to.RSSetScissorRects(asked('RSGetScissorRects').rects);
    const targets = asked('OMGetRenderTargets', D3D10_LIMITS.SIMULTANEOUS_RENDER_TARGETS);
    to.OMSetRenderTargets(targets.views, targets.depthStencilView);
    const blend = asked('OMGetBlendState');
    to.OMSetBlendState(blend.state, blend.blendFactor, blend.sampleMask);
    const depth = asked('OMGetDepthStencilState');
    to.OMSetDepthStencilState(depth.state, depth.stencilRef);
    to.SOSetTargets(asked('SOGetTargets', D3D10_LIMITS.SO_BUFFER_SLOTS).buffers);
    to.CSSetUnorderedAccessViews(0, asked('CSGetUnorderedAccessViews', 0,
        D3D11_LIMITS.UNORDERED_ACCESS_SLOTS_1).views);
    to.OMSetRenderTargetsAndUnorderedAccessViews(-1, [], null, 0, 0,
        asked('OMGetRenderTargetsAndUnorderedAccessViews', 0, 0,
            D3D11_LIMITS.UNORDERED_ACCESS_SLOTS_1).unordered);
    for (const name of STAGES)
    {
        to[`${name}SetShaderResources`](0, asked(`${name}GetShaderResources`, 0,
            D3D10_LIMITS.SHADER_RESOURCE_SLOTS).views);
    }
    held.forEach(release);
}
