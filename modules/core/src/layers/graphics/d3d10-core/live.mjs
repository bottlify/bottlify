/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device whose drawing is the core's alone (`drawing.mjs`), as `d3d10/device.js` asks it: in the
 * place of its renderer and of what it holds bound. An object of the program is named by a number
 * the core gives, and ends there as it ends here. What is bound is known to the core and to the
 * side that records, and not here.
 */

import { D3D10_COMMANDS } from '../d3d10/commands.js';
import {
    D3D10_BIND, D3D10_RESOURCE_DIMENSION, D3D10_RESOURCE_MISC, D3D10_USAGE,
    D3D11_BIND_UNORDERED_ACCESS, D3D11_RESOURCE_MISC, FORMAT_INFO, formatPitch,
} from '../d3d10/constants.js';
import { STATE_KIND } from '../d3d10/states.js';
import { utf8 } from '../../../system/text.js';
import { BINDS, HOLDS_COUNTS, OBJECT, SAID, SHARED, STAGE, createDrawing } from './drawing.mjs';

/** D3D10_MAP's, as an unmap names them. */
const WRITE = 2, WRITE_DISCARD = 4, WRITE_NO_OVERWRITE = 5;
const { BUFFER, TEXTURE1D, TEXTURE3D } = D3D10_RESOURCE_DIMENSION;
/** So many kinds of what the core has not: a program that fills them has said enough. */
const MOST_KINDS = 400;

const floats = new Float32Array(1);
const floatWords = new Uint32Array(floats.buffer);
/** A float's bits. @param {number} value */
const bits = value=>{
    floats[0] = value;
    return floatWords[0];
};

/** @param {any} object  none is zero */
const numberOf = object=>(object ? object.drawnAs : 0);

/** Each state's structure in words. cold: as one is made.
 * @type {Record<string, [number, (desc: any) => number[]]>} */
const STATES = {
    [STATE_KIND.DEPTH_STENCIL]: [OBJECT.DEPTH, desc=>[+desc.DepthEnable, desc.DepthWriteMask,
        desc.DepthFunc, +desc.StencilEnable, desc.StencilReadMask | desc.StencilWriteMask << 8,
        ...[desc.FrontFace, desc.BackFace].flatMap(face=>[face.StencilFailOp,
            face.StencilDepthFailOp, face.StencilPassOp, face.StencilFunc])]],
    [STATE_KIND.RASTERIZER]: [OBJECT.RASTER, desc=>[desc.FillMode, desc.CullMode,
        +desc.FrontCounterClockwise, desc.DepthBias, bits(desc.DepthBiasClamp),
        bits(desc.SlopeScaledDepthBias), +desc.DepthClipEnable, +desc.ScissorEnable]],
    [STATE_KIND.SAMPLER]: [OBJECT.SAMPLER, desc=>[desc.Filter, desc.AddressU, desc.AddressV,
        desc.AddressW, bits(desc.MipLODBias), desc.MaxAnisotropy, desc.ComparisonFunc,
        ...desc.BorderColor.map(bits), bits(desc.MinLOD), bits(desc.MaxLOD)]],
};
/** @param {any} desc  D3D10_BLEND_DESC1 */
const blendWords = desc=>[+desc.AlphaToCoverageEnable, +desc.IndependentBlendEnable,
    ...desc.RenderTarget.flatMap((/** @type {any} */ one)=>[+one.BlendEnable, one.SrcBlend,
        one.DestBlend, one.BlendOp, one.SrcBlendAlpha, one.DestBlendAlpha, one.BlendOpAlpha,
        one.RenderTargetWriteMask])];

/**
 * A level of a resource, as the program has its bytes.
 *
 * @param {any} resource @param {number} level
 */
const levelOf = ({ desc, dimension }, level)=>{
    if (dimension === BUFFER)
    {
        return { rowPitch: desc.ByteWidth, rows: 1, depth: 1 };
    }
    const side = (/** @type {number} */ length)=>Math.max(1, length >> level);
    return { ...formatPitch(desc.Format, side(desc.Width), dimension === TEXTURE1D ? 1
        : side(desc.Height)), depth: dimension === TEXTURE3D ? side(desc.Depth) : 1 };
};
/** Where a subresource begins, and how many bytes it has. @param {any} resource
 * @param {number} subresource */
const placeOf = (resource, subresource)=>{
    const { MipLevels = 1 } = resource.desc;
    const lengths = Array.from({ length: MipLevels }, (_, level)=>{
        const { rowPitch, rows, depth } = levelOf(resource, level);
        return rowPitch * rows * depth;
    });
    const sum = (/** @type {number[]} */ list)=>list.reduce((all, one)=>all + one, 0);
    const level = subresource % MipLevels;
    return { at: (subresource - level) / MipLevels * sum(lengths) + sum(lengths.slice(0, level)),
        length: lengths[level] };
};
/** @param {any} resource */
const subresourcesOf = ({ desc })=>(desc.MipLevels ?? 1) * (desc.ArraySize ?? 1);

/**
 * @param {WebAssembly.Module} module  `drawing.wasm`
 * @param {import('../d3d10/device.js').DeviceOptions & { onScreen?: any }} options
 *     what the device is made with
 * @param {boolean} eleven  Direct3D 11 made it
 */
export function createLive(module, options, eleven){
    const { guest, frames, gpuDevice } = options;
    const backend = /** @type {any} */ (options.backend);
    /** The presents whose frames have not gone. @type {(number | undefined)[]} */
    const tickets = [];
    /** @type {WeakMap<any, any>} */
    const screens = new WeakMap();
    const figures = { frames: 0, draws: 0, rings: 0 };
    /** What the core has no part for, by what is said before its numbers: how many times, the first
     * frame and the last, and all that was said at first.
     * @type {Map<string, { times: number, from: number, to: number, what: string }>} */
    const lacking = new Map();
    /** Such a call is left out, which is a loss. @param {string} what @returns {null} */
    const lacks = what=>{
        const [name] = what.split('; ');
        const known = lacking.get(name);
        if (known)
        {
            known.times++;
            known.to = figures.frames;
        }
        else if (lacking.size < MOST_KINDS)
        {
            lacking.set(name, { times: 1, from: figures.frames, to: figures.frames, what });
        }
        options.divergence?.('Direct3D 10', `the core in Rust has not: ${what}`, 'loss');
        return null;
    };
    /** Calls of the ring by slot, and unmaps by how. */
    const calls = new Uint32Array(128), unmaps = new Uint32Array(8);

    const drawing = createDrawing(module, gpuDevice, {
        say: (detail, what)=>(what === SAID.LACKS ? lacks(detail)
            : options.divergence?.('Direct3D 10', detail,
                what === SAID.LOST ? 'loss' : undefined)),
        guest, unclips: options.depthClipControl, floors: eleven, keeps: eleven,
        blocks: options.compressedTextures !== false,
        leaves: texture=>options.sharing?.leave(texture),
        submitting: ()=>options.onScreen?.overwriting(),
        show(texture){
            let screen = screens.get(texture);
            if (!screen)
            {
                screen = backend.surfaceOver(texture, { label: 'Direct3D 10 Rust',
                    width: texture.width, height: texture.height, format: texture.format });
                screens.set(texture, screen);
            }
            const frame = backend.beginFrame();
            try
            {
                frame.present(screen);
            }
            finally
            {
                frame.end();
            }
            const ticket = tickets.shift();
            ticket && frames?.submitted(ticket);
        },
        answered: ()=>settle(),
    });
    /** A record of the ring, for a call that came beside it.
     * @param {string} name @param {...number} words */
    const record = (name, ...words)=>drawing.play(Uint32Array.of(D3D10_COMMANDS.commandSlot(name),
        (words.length + 2) * 4, ...words));

    /** An object of the program's, made for the core. @param {any} object @param {number} kind
     * @param {...(number | Uint8Array)} parts */
    const made = (object, kind, ...parts)=>{
        const number = drawing.name();
        drawing.make(kind, number, ...parts);
        object.drawnAs = number;
        // A swap chain's are there while it or the program has them (`retain`).
        [object.drawnGone, object.drawnAgain] = object.backBufferIndex === undefined
            ? [gone, again] : [null, null];
    };
    const gone = (/** @type {any} */ object)=>drawing.letGo(object.drawnAs);
    /** It is there yet: what gave it to the program holds it. */
    const again = (/** @type {any} */ object)=>drawing.takeBack(object.drawnAs);

    /** How many hold each buffer of a swap chain: the chain, and the program.
     * @type {WeakMap<any, number>} */
    const chained = new WeakMap();
    /** Whether it is such a buffer, and no view that holds it. @param {any} resource
     * @param {any} holder */
    const isChained = (resource, holder)=>resource.backBufferIndex !== undefined
        && holder.dimensionName === undefined;

    // --- what the program maps ---

    /** Where each resource lies, its first storage first, then the blocks of as many as there were.
     * @type {WeakMap<any, number[]>} */
    const storages = new WeakMap();
    /** @param {any} resource @param {number} length */
    const storageOf = (resource, length)=>{
        const { Usage, CPUAccessFlags = 0 } = resource.desc;
        const staged = Usage === D3D10_USAGE.STAGING;
        if (!guest || CPUAccessFlags === 0 || (!staged && Usage !== D3D10_USAGE.DYNAMIC))
        {
            return 0;
        }
        const place = guest.allocate(length);
        place && storages.set(resource, [place]);
        return place;
    };
    /** @param {any} resource */
    const firstOf = resource=>storages.get(resource)?.[0] ?? 0;
    /** @param {any} resource */
    const lengthOf = resource=>{
        const { at, length } = placeOf(resource, subresourcesOf(resource) - 1);
        return at + length;
    };

    /**
     * @param {any} resource @param {number} subresource @param {any} box
     * @param {import('../internal/guest-span.js').ByteSource} data @param {number} pitch
     * @param {number} slice
     */
    const update = (resource, subresource, box, data, pitch, slice)=>{
        const number = numberOf(resource);
        if (resource.dimension === BUFFER)
        {
            const left = box ? box.left : 0;
            const length = Math.min(box ? box.right : resource.desc.ByteWidth,
                resource.desc.ByteWidth) - left;
            length > 0 && drawing.update(number, left, data, length);
            return;
        }
        const level = levelOf(resource, subresource % resource.desc.MipLevels);
        const edge = FORMAT_INFO[resource.desc.Format].blockEdge;
        const rows = box ? Math.ceil((box.bottom - box.top) / edge) : level.rows;
        const row = box ? formatPitch(resource.desc.Format, box.right - box.left, 1).rowPitch
            : level.rowPitch;
        const depth = box ? box.back - box.front : level.depth;
        drawing.updateTexture(number, subresource, box, data, pitch, slice,
            slice * (depth - 1) + pitch * (rows - 1) + row);
    };

    // --- what the samples of draws are counted by ---

    /** Counters whose count is not known yet. @type {Set<any>} */
    const counting = new Set();
    const settle = ()=>{
        for (const [mark, number] of marks)
        {
            const words = drawing.streamed(number);
            mark.failed = Number.isNaN(words?.[0]);
            mark.words = words?.map(word=>word || 0) ?? null;
            words && marks.delete(mark);
        }
        for (const counter of counting)
        {
            const count = counter.ended ? drawing.counted(counter.number) : null;
            if (count !== null)
            {
                counting.delete(counter);
                counter.failed = Number.isNaN(count);
                counter.samples = count;
                counter.settled = true;
                drawing.forgetCount(counter.number);
                options.occlusionCounted?.();
            }
        }
    };
    let counters = 0;
    /** What the streams had counted where each was asked for. @type {Map<any, number>} */
    const marks = new Map();

    const renderer = {
        /** @param {any} resource @param {any[] | null} data */
        resourceCreated(resource, data){
            const { desc, dimension } = resource;
            const length = lengthOf(resource);
            const place = storageOf(resource, length);
            const sides = dimension === BUFFER ? [BUFFER, length, 1, 1, 1, 1, 0]
                : [dimension, desc.Width, desc.Height ?? 1, desc.Depth ?? 1, desc.MipLevels,
                    desc.ArraySize ?? 1, desc.Format];
            if (desc.Usage === D3D10_USAGE.STAGING)
            {
                // Its first bytes are in the program's memory already.
                made(resource, OBJECT.STAGED, ...sides, place >>> 0, Math.floor(place / 2 ** 32));
                return;
            }
            if (dimension === BUFFER)
            {
                const counts = (desc.MiscFlags11 ?? 0) & D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS
                    ? HOLDS_COUNTS : 0;
                made(resource, OBJECT.BUFFER, length, desc.Usage, desc.BindFlags | counts,
                    place >>> 0, Math.floor(place / 2 ** 32));
                place && drawing.watch(place, length);
            }
            else
            {
                const { share } = resource;
                const shares = ((desc.MiscFlags ?? 0) & (D3D10_RESOURCE_MISC.SHARED
                    | D3D10_RESOURCE_MISC.SHARED_KEYEDMUTEX)) !== 0;
                // What another device made, where it has drawn with it, or made here for both.
                const texture = share && options.sharing?.use(share);
                texture ? made(resource, OBJECT.GIVEN, drawing.take(texture), ...sides,
                    desc.SampleDesc.Count, desc.BindFlags)
                    : made(resource, OBJECT.TEXTURE, ...sides, desc.SampleDesc.Count,
                        desc.BindFlags | (shares || share ? SHARED : 0));
                share && !texture && options.sharing?.use(share, drawing.share(numberOf(resource)));
                for (let at = 0; at < (place ? subresourcesOf(resource) : 0); at++)
                {
                    const part = placeOf(resource, at);
                    drawing.watch(place + part.at, part.length);
                }
            }
            data?.forEach((one, at)=>{
                const { rowPitch, rows } = levelOf(resource, at % (desc.MipLevels ?? 1));
                const pitch = one.SysMemPitch || rowPitch;
                update(resource, at, null, one.pSysMem, pitch,
                    one.SysMemSlicePitch || pitch * rows);
            });
        },
        /** @param {any} resource */
        resourceReleased(resource){
            const places = storages.get(resource) ?? [];
            storages.delete(resource);
            places.forEach((place, number)=>{
                for (let at = 0; at < subresourcesOf(resource); at++)
                {
                    drawing.unwatch(place + placeOf(resource, at).at);
                }
                // The first of a block.
                (number & number - 1) === 0 && guest?.free?.(place);
            });
        },
        /** More places for a buffer, as the guest's map moves it. @param {any} resource
         * @param {number} count @param {number} stride */
        addStorages(resource, count, stride){
            const places = storages.get(resource);
            if (!places || !drawing.watches(places[0]))
            {
                return 0;
            }
            const length = lengthOf(resource);
            const block = guest?.allocate(count * stride) ?? 0;
            for (let at = 0; at < (block ? count : 0); at++)
            {
                places.push(block + at * stride);
                drawing.watch(block + at * stride, length);
            }
            return block;
        },
        /** @param {any} resource */
        guestOf: resource=>(storages.has(resource)
            ? { base: firstOf(resource), length: lengthOf(resource) } : null),
        /** @param {any} resource @param {number} subresource */
        map(resource, subresource){
            const { at, length } = placeOf(resource, subresource);
            const { rowPitch, rows } = levelOf(resource, subresource
                % (resource.desc.MipLevels ?? 1));
            const place = firstOf(resource);
            return place ? { data: null, rowPitch, depthPitch: rowPitch * rows, address: place + at,
                bytes: length } : null;
        },
        /** @param {any} resource @param {number} subresource @param {boolean} discard
         * @param {boolean} noOverwrite */
        unmap(resource, subresource, discard, noOverwrite){
            const how = discard ? WRITE_DISCARD : noOverwrite ? WRITE_NO_OVERWRITE : WRITE;
            unmaps[how]++;
            if (resource.desc.Usage !== D3D10_USAGE.DYNAMIC || !storages.has(resource))
            {
                return;
            }
            if (resource.dimension === BUFFER)
            {
                drawing.unmap(numberOf(resource), 0, how);
                return;
            }
            drawing.unmapTexture(numberOf(resource), subresource,
                firstOf(resource) + placeOf(resource, subresource).at);
        },
        /** @param {any} resource @param {number} place @param {boolean} discard
         * @param {boolean} noOverwrite */
        unmapStorage(resource, place, discard, noOverwrite){
            drawing.unmap(numberOf(resource), place, discard ? WRITE_DISCARD
                : noOverwrite ? WRITE_NO_OVERWRITE : WRITE);
        },
        /** @param {any} resource */
        pendingReadback: resource=>drawing.landed(numberOf(resource)),
        stillRead: ()=>false,
        readBack: ()=>lacks('a device context opened over a texture'),
        /** @param {any} resource @param {any} holder  a view, the swap chain, or itself for the
         *     program */
        retain(resource, holder){
            if (isChained(resource, holder))
            {
                const held = chained.get(resource) ?? 0;
                chained.set(resource, held + 1);
                held || again(resource);
            }
        },
        /** @param {any} resource @param {any} holder */
        letGo(resource, holder){
            if (isChained(resource, holder))
            {
                const held = (chained.get(resource) ?? 0) - 1;
                chained.set(resource, held);
                held || gone(resource);
            }
        },
        /** What another device opens a texture by: the GPU's own. @param {any} resource */
        shareBacking: resource=>({ texture: drawing.share(numberOf(resource)) }),
        /** One over a texture another device made, which its share has. @param {any} resource */
        adoptBacking(resource){
            this.resourceCreated(resource, null);
        },
        // The core has them, or the GPU.
        gpuArguments: ()=>true,
        updateSubresource: update,
        /** @param {any} to @param {number} into @param {{ x: number, y: number, z: number }} at
         * @param {any} from @param {number} of @param {any} box */
        copySubresourceRegion(to, into, at, from, of, box){
            drawing.copy(numberOf(to), into, [at.x, at.y, at.z], numberOf(from), of, box);
        },
        /** @param {any} to @param {any} from */
        copyResource: (to, from)=>drawing.copyAll(numberOf(to), numberOf(from)),
        /** @param {any} _ @param {any} range @param {any} view */
        generateMips: (_, range, view)=>drawing.mips(numberOf(view)),
        /** @param {any} to @param {number} into @param {any} from @param {number} of
         * @param {number} format */
        resolve: (to, into, from, of, format)=>drawing.resolve(numberOf(to), into, numberOf(from),
            of, format),
        /** @param {any} view @param {ArrayLike<number>} colour */
        clearRenderTargetView: (view, colour)=>record('ClearRenderTargetView', numberOf(view),
            bits(colour[0]), bits(colour[1]), bits(colour[2]), bits(colour[3])),
        /** @param {any} view @param {number} flags @param {number} depth @param {number} stencil */
        clearDepthStencilView: (view, flags, depth, stencil)=>record('ClearDepthStencilView',
            numberOf(view), flags, bits(depth), stencil),
        /** @param {any} view @param {ArrayLike<number>} values @param {boolean} float */
        clearUnorderedAccessView: (view, values, float)=>drawing.clearWritten(numberOf(view),
            values, float),
        /** @param {any} to @param {number} offset @param {any} view */
        copyStructureCount: (to, offset, view)=>drawing.copyCount(numberOf(to), offset,
            numberOf(view)),
        /** @param {any} _ @param {any} groups  the grid, or where a buffer has it */
        dispatch: (_, { x, y, z, buffer, offset })=>(buffer
            ? drawing.dispatchIndirect(numberOf(buffer), offset) : drawing.dispatch(x, y, z)),
        drawAuto: drawing.drawAuto,
        /** @param {readonly any[]} buffers @param {readonly number[]} offsets */
        streamTargets: (buffers, offsets)=>drawing.streamTo(buffers.map(numberOf),
            buffers.map((_, at)=>offsets[at] ?? 0)),
        streamStatistics(){
            const mark = { words: /** @type {number[] | null} */ (null), failed: false };
            drawing.countStreams(++counters);
            marks.set(mark, counters);
            return mark;
        },
        /** @param {any} _ @param {any} asked */
        draw(_, asked){
            figures.draws++;
            if (asked.indirect)
            {
                drawing.drawIndirect(asked.indexCount !== undefined,
                    numberOf(asked.indirect.buffer), asked.indirect.offset);
                return;
            }
            const { instanceCount: instances = 1, startInstance = 0 } = asked;
            asked.indexCount === undefined ? record('DrawInstanced', asked.vertexCount, instances,
                asked.startVertex, startInstance) : record('DrawIndexedInstanced', asked.indexCount,
                instances, asked.startIndex, asked.baseVertex, startInstance);
        },
        beginOcclusion(){
            const counter = { samples: 0, ended: false, settled: false, failed: false,
                number: ++counters };
            drawing.countFrom(counter.number);
            counting.add(counter);
            return counter;
        },
        /** @param {any} counter */
        endOcclusion(counter){
            counter.ended = true;
            drawing.countTo(counter.number);
            settle();
        },
        flush: ()=>drawing.finish(),
        recorded: drawing.frame,
        submitted: drawing.frameGone,
        /** @param {any} back */
        present(back){
            figures.frames++;
            tickets.push(frames?.recorded());
            return drawing.present(numberOf(back)) ?? Promise.resolve();
        },
        idle: async()=>drawing.gone(),
        diagnostics: ()=>({ ...figures, held: drawing.held(),
            // cold: a line each, for a report (`d3d10Lacks`).
            lacks: [...lacking.values()].map(one=>`${one.times} times, frames ${one.from} to ${
                one.to}: ${one.what}`),
            // cold: for a report.
            ring: Object.fromEntries([...calls.entries()].filter(([, count])=>count > 0)
                .map(([slot, count])=>[D3D10_COMMANDS.commandName(slot), count])),
            unmaps: Object.fromEntries([...unmaps.entries()].filter(([, count])=>count > 0)) }),
        /** Once its frames have gone. @returns {Promise<void>} */
        dispose: ()=>drawing.gone().then(drawing.close),
        /** The GPU's device goes too, and what waits with it. */
        end: drawing.close,
    };

    const state = stateOf(drawing, record, detail=>options.divergence?.('Direct3D 10', detail));
    return { renderer, state,
        /** A view, a shader, a layout or a state, as the device made it. @param {any} object
         * @param {any} [what]  a shader's program, or the flag a view is bound by */
        made(object, what){
            if (object.drawnAs)
            {
                return;
            }
            if (ArrayBuffer.isView(what))
            {
                made(object, OBJECT.SHADER, /** @type {Uint8Array} */ (what));
            }
            else if (object.elements)
            {
                made(object, OBJECT.LAYOUT, object.elements.length, ...object.elements.flatMap(
                    (/** @type {any} */ one)=>[utf8.encode(one.SemanticName),
                        one.SemanticIndex ?? 0, one.Format, one.InputSlot,
                        one.AlignedByteOffset >>> 0, one.InputSlotClass ?? 0,
                        one.InstanceDataStepRate ?? 0]));
            }
            else if (object.dimensionName)
            {
                viewMade(object, what, made);
            }
            else
            {
                /** @type {{ desc?: any }} */
                const held = {};
                object.GetDesc1 ? object.GetDesc1(held) : object.GetDesc(held);
                const [kind, words] = STATES[object.kind] ?? [OBJECT.BLEND, blendWords];
                made(object, kind, ...words(held.desc));
            }
        },
        /** What a geometry shader streams out, once the device has said it. @param {any} shader */
        streamed({ drawnAs, rasterizedStream, streamOutput }){
            const { entries, strides } = streamOutput ?? { entries: [], strides: null };
            drawing.streamsOut(drawnAs, rasterizedStream, ...[0, 1, 2, 3].map(at=>
                strides?.[at] ?? 0), entries.length, ...entries.flatMap(
                (/** @type {any} */ one)=>[utf8.encode(one.SemanticName ?? ''), one.Stream ?? 0,
                    one.SemanticIndex, one.StartComponent, one.ComponentCount, one.OutputSlot]));
        },
        /** Records of the program's ring, the objects in them in order.
         * @param {import('../internal/guest-span.js').ByteSource} records
         * @param {readonly any[]} objects @param {number} [from] @param {number} [to] */
        commands(records, objects, from = 0, to = records.byteLength){
            figures.rings++;
            return drawing.ring(records, from, to, words=>
                D3D10_COMMANDS.numbered(words, objects, numberOf, calls));
        } };
}

/** @param {any} view @param {number} bind  what of D3D10_BIND_FLAG
 * @param {(object: any, kind: number, ...parts: number[]) => void} made */
function viewMade(view, bind, made){
    /** @type {{ desc?: any }} */
    const held = {};
    view.GetDesc(held);
    const { desc } = held;
    const { resource, range } = view;
    const of = resource.drawnAs;
    if (!range)
    {
        const raw = ((desc.Flags ?? 0) & 1) !== 0;
        const elements = [desc.Format, desc.ElementOffset ?? desc.FirstElement,
            desc.ElementWidth ?? desc.NumElements, raw ? 4 : desc.Format === 0
                ? resource.desc.StructureByteStride : FORMAT_INFO[desc.Format].bytesPerPixel];
        bind === D3D11_BIND_UNORDERED_ACCESS ? made(view, OBJECT.WRITTEN, of, 0, ...elements)
            : made(view, OBJECT.BUFFER_VIEW, of, ...elements);
        return;
    }
    if (bind === D3D11_BIND_UNORDERED_ACCESS)
    {
        made(view, OBJECT.WRITTEN, of, 1, desc.Format, range.mip, range.first, range.count);
        return;
    }
    if (bind === D3D10_BIND.SHADER_RESOURCE)
    {
        made(view, OBJECT.TEXTURE_VIEW, of, desc.Format, desc.ViewDimension, range.mip,
            range.levels, range.first, range.count);
        return;
    }
    made(view, OBJECT.TEXTURE_TARGET, of, desc.Format, range.mip, range.first, range.count,
        desc.Flags ?? 0);
}

/**
 * What is bound, in the place of `d3d10/pipeline.js`: each setter a record of the ring, and no
 * getter, as the side that records answers those.
 *
 * @param {ReturnType<typeof createDrawing>} drawing
 * @param {(name: string, ...words: number[]) => void} record
 * @param {(detail: string) => void} diverge
 */
function stateOf(drawing, record, diverge){
    /** @param {string} name */
    const one = name=>(/** @type {any} */ object)=>record(name, numberOf(object));
    /** @param {string} name */
    const slots = name=>(/** @type {number} */ start, /** @type {readonly any[]} */ objects)=>
        record(name, start, objects.length, ...objects.map(numberOf));
    const nothing = ()=>{};
    /** A stage by its records, or by its number where it has none.
     * @param {string} name @param {number} [number] */
    const stage = (name, number)=>{
        /** @param {number} what */
        const binds = what=>(/** @type {number} */ start, /** @type {readonly any[]} */ objects)=>
            drawing.setStage(/** @type {number} */ (number), what, start, objects.map(numberOf));
        return {
            [`${name}SetShader`]: number ? (/** @type {any} */ shader)=>binds(BINDS.SHADER)(0,
                [shader]) : one(`${name}SetShader`),
            ...Object.fromEntries(Object.entries({ ConstantBuffers: BINDS.CONSTANTS,
                ShaderResources: BINDS.VIEWS, Samplers: BINDS.SAMPLERS }).map(([kind, what])=>
                [`${name}Set${kind}`, number ? binds(what) : slots(`${name}Set${kind}`)])) };
    };
    /** @param {number} at  the stage @param {number} start @param {readonly any[] | null} views
     * @param {readonly number[] | null} counts */
    const write = (at, start, views, counts)=>drawing.setWritten(at, start,
        (views ?? []).map(numberOf), (views ?? []).map((_, slot)=>counts?.[slot] ?? -1));
    /** @param {readonly any[]} targets @param {any} depth */
    const setTargets = (targets, depth)=>record('OMSetRenderTargets', (targets ?? []).length,
        numberOf(depth), ...(targets ?? []).map(numberOf));
    const unasked = ()=>{
        throw new Error('what is bound is asked of the side that records');
    };
    return {
        snapshot: nothing,
        clear: ()=>drawing.forget(0),
        capture: unasked,
        /** @param {number | null} next @returns {any}  what stands for the bindings there were */
        exchange: next=>drawing.exchange(next ?? 0),
        /** @param {number} kept */
        letGo: kept=>drawing.forget(kept),
        /** The bindings a command list begins with. @param {any} from */
        restore(from){
            bindAll(from, this.methods);
        },
        methods: /** @type {any} */ ({
            ...stage('VS'), ...stage('GS'), ...stage('PS'),
            ...stage('HS', STAGE.HULL), ...stage('DS', STAGE.DOMAIN), ...stage('CS', STAGE.COMPUTE),
            /** @param {number} start @param {readonly any[] | null} views
             * @param {readonly number[]} counts */
            CSSetUnorderedAccessViews: (start, views, counts)=>write(3, start, views, counts),
            SOSetTargets: (/** @type {readonly any[] | null} */ buffers)=>drawing.streamTo(
                (buffers ?? []).map(numberOf), (buffers ?? []).map(()=>-1)),
            SetPredication: (/** @type {any} */ predicate)=>void (predicate && diverge(
                'predication is recorded and never consulted: every draw runs')),
            IASetInputLayout: one('IASetInputLayout'),
            /** @param {number} start @param {readonly any[]} buffers
             * @param {ArrayLike<number>} strides @param {ArrayLike<number>} offsets */
            IASetVertexBuffers: (start, buffers, strides, offsets)=>record('IASetVertexBuffers',
                start, buffers.length, ...buffers.map(numberOf),
                ...buffers.map((_, at)=>strides?.[at] ?? 0),
                ...buffers.map((_, at)=>offsets?.[at] ?? 0)),
            /** @param {any} buffer @param {number} format @param {number} offset */
            IASetIndexBuffer: (buffer, format, offset)=>record('IASetIndexBuffer',
                numberOf(buffer), format, offset),
            /** @param {number} topology */
            IASetPrimitiveTopology: topology=>record('IASetPrimitiveTopology', topology),
            RSSetState: one('RSSetState'),
            /** @param {readonly any[] | null} all */
            RSSetViewports: all=>record('Context.RSSetViewports', (all ?? []).length,
                ...(all ?? []).flatMap(of=>[of.TopLeftX, of.TopLeftY, of.Width, of.Height,
                    of.MinDepth, of.MaxDepth].map(bits))),
            /** @param {readonly any[] | null} all */
            RSSetScissorRects: all=>record('RSSetScissorRects', (all ?? []).length,
                ...(all ?? []).flatMap(of=>[of.left, of.top, of.right, of.bottom])),
            OMSetRenderTargets: setTargets,
            /** @param {number} count @param {readonly any[]} targets @param {any} depth
             * @param {number} start @param {number} writes @param {readonly any[] | null} views
             * @param {readonly number[]} counts */
            OMSetRenderTargetsAndUnorderedAccessViews(count, targets, depth, start, writes, views,
                counts)
            {
                // D3D11_KEEP_RENDER_TARGETS_AND_DEPTH_STENCIL, _KEEP_UNORDERED_ACCESS_VIEWS.
                count >>> 0 === 0xffffffff || setTargets(targets, depth);
                writes >>> 0 === 0xffffffff || write(1, start, views, counts);
            },
            /** @param {any} state @param {ArrayLike<number> | null} factor @param {number} mask */
            OMSetBlendState: (state, factor, mask)=>record('OMSetBlendState', numberOf(state), mask,
                factor ? 1 : 0, ...Array.from(factor ?? [1, 1, 1, 1], bits)),
            /** @param {any} state @param {number} reference */
            OMSetDepthStencilState: (state, reference)=>record('OMSetDepthStencilState',
                numberOf(state), reference),
        }),
    };
}

/** Bindings a deferred context held (`d3d10/pipeline.js`), set one after another.
 * @param {any} from @param {any} methods */
function bindAll(from, methods){
    for (const [stage, bound] of Object.entries(from.stages))
    {
        const name = stage.toUpperCase();
        methods[`${name}SetShader`](bound.shader);
        methods[`${name}SetConstantBuffers`](0, bound.constantBuffers);
        methods[`${name}SetSamplers`](0, bound.samplers);
    }
    methods.IASetInputLayout(from.inputLayout);
    methods.IASetVertexBuffers(0, from.vertexBuffers, from.vertexStrides, from.vertexOffsets);
    methods.IASetIndexBuffer(from.indexBuffer, from.indexFormat, from.indexOffset);
    methods.IASetPrimitiveTopology(from.topology);
    methods.RSSetState(from.rasterizerState);
    methods.RSSetViewports(from.viewports);
    methods.RSSetScissorRects(from.scissorRects);
    methods.OMSetRenderTargets(from.renderTargets, from.depthStencilView);
    methods.OMSetBlendState(from.blendState, from.blendFactor, from.sampleMask);
    methods.OMSetDepthStencilState(from.depthStencilState, from.stencilRef);
    methods.SOSetTargets(from.streamOutput);
    methods.CSSetUnorderedAccessViews(0, from.computeViews);
    methods.OMSetRenderTargetsAndUnorderedAccessViews(-1, [], null, 0, 0, from.pixelViews);
    for (const [stage, bound] of Object.entries(from.stages))
    {
        methods[`${stage.toUpperCase()}SetShaderResources`](0, bound.shaderResources);
    }
}
