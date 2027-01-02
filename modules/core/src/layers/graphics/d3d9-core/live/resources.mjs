/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { commandSlot } from '../../d3d9/commands.js';
import { D3DLOCK, D3DPRESENTFLAG } from '../../d3d8/constants.js';
import { HANDED } from '../../internal/handed.js';
import { D3DPOOL, FORMAT_INFO, surfaceBytes } from '../../d3d9/constants.js';
import { ByPlace } from '../../remote/by-place.js';
import { D3DLOCK_NO_DIRTY_UPDATE, levelExtent } from '../../d3d9/resources.js';

/** @param {Uint32Array} words @param {number} at @param {any} rect */
function writeRect(words, at, rect){
    words[at] = rect?.left ?? 0;
    words[at + 1] = rect?.top ?? 0;
    words[at + 2] = rect?.right ?? 0;
    words[at + 3] = rect?.bottom ?? 0;
}

/** @param {any} elements */
export function declaration(elements){
    const bytes = new Uint8Array(elements.length*8);
    const v = new DataView(bytes.buffer);
    for (let i = 0; i < elements.length; i++)
    {
        const e = elements[i];
        v.setUint16(8*i, e.Stream, true);
        v.setUint16(8*i+2, e.Offset, true);
        bytes[8*i+4] = e.Type;
        bytes[8*i+5] = e.Method;
        bytes[8*i+6] = e.Usage;
        bytes[8*i+7] = e.UsageIndex;
    }
    return bytes;
}

/**
 * What is said of a shader the compiler refused: every draw with it is lost.
 *
 * @param {{ id: number, pixel: boolean, code: number, word: number, opcode: number }} failure
 */
export const refusedShader = ({ id, pixel, code, word, opcode })=>
    `${pixel ? 'pixel' : 'vertex'} shader ${id} was not drawn (compiler error ${code} at word ${
        word}, opcode ${opcode})`;

/** What a shader's reads call the kinds of texture, by the core's numbers. */
const KINDS = ['', '', 'flat', 'cube', 'volume'];

/**
 * What is said of a texture bound where a shader declares another kind: its reads are black.
 *
 * @param {number} stage @param {number} bound @param {number} declared
 */
export const unlikeTexture = (stage, bound, declared)=>`a ${KINDS[bound]} texture at stage ${stage}`
    + ` is read as black: the shader declares a ${KINDS[declared]} one`;

/**
 * Wrap successful creation and lifetime calls on the COM side of the worker.
 *
 * @param {any} obj @param {string} name @param {any} done
 */
export function after(obj, name, done){
    const original = obj[name];
    if (typeof original !== 'function')
    {
        throw new Error('D3D9 method unavailable ' + name);
    }
    obj[name] = function(/** @type {any[]} */ ...args){
        const result = original.apply(this, args);
        if (result === 0)
        {
            done(...args);
        }
        return result;
    };
}

/**
 * A device's part in Rust ends with its last reference or with its root, whichever is first: a
 * program that ends by itself releases nothing, and its run's memory would stay held.
 *
 * @param {any} device @param {Set<() => void>} open  what the root has to end, told by `gone`
 * @param {(left: number) => boolean} gone  by the count a release left @param {() => void} end
 */
export function endsWithRoot(device, open, gone, end){
    const close = ()=>void (open.delete(close) && end());
    open.add(close);
    const release = device.release;
    device.release = function(){
        const left = release.call(device);
        gone(left) && close();
        return left;
    };
}

/**
 * @param {any} device @param {any} guest @param {any} probe @param {any} memory
 * @param {any} [backend] @param {any} [parameters] @param {any} [loans] @param {boolean} [eight]
 */
export function resources(device, guest, probe, memory, backend, parameters, replayed = false,
    loans = null, eight = false)
{
    const held = new WeakMap();
    const images = new Map();
    /** What a present looks over for what was let go of: a list, as a set's walk makes an object a
     * step. Each knows its place in it (`at`). @type {any[]} */
    const live = [];
    /** @param {any} ref */
    function enlist(ref){
        if (ref.at === undefined)
        {
            ref.at = live.length;
            live.push(ref);
        }
    }
    /** @param {any} ref */
    function strike(ref){
        const last = live.pop();
        if (last !== ref)
        {
            live[ref.at] = last;
            last.at = ref.at;
        }
        ref.at = undefined;
    }
    const takers = loans?.takers;
    /** The levels' ranges, by where they lie: a level's fence names one for every level of
     * hundreds of textures. @type {ByPlace<{ address: number, length: number, ref: any }>} */
    const placed = new ByPlace();
    /** The textures not looked up yet, and those with no storage. @type {Set<any>} */
    const unplaced = new Set();
    /** @param {any} ref */
    function put(ref){
        // cold: once a texture, and only where a lend was refused.
        const { owner, format, w, h, depth, spans } = ref.image;
        ref.ranges = [];
        for (let place = 0; place < owner.levels * (owner.cube ? 6 : 1); place++)
        {
            const level = place % owner.levels;
            const span = owner.volume ? volumeSpan(owner, spans, level) : null;
            const address = span ? span.at
                : owner.levelBase(Math.floor(place / owner.levels), level);
            const length = span ? span.slicePitch * levelExtent(depth, level)
                : surfaceBytes(format, levelExtent(w, level), levelExtent(h, level));
            if (address && length)
            {
                const range = { address, length, ref };
                ref.ranges.push(range);
                placed.add(range);
            }
        }
        unplaced.delete(ref);
    }
    /** The texture taken last for a range: found again by the next of its frames. @type {any} */
    let taken = null;
    const takeRange = (/** @type {{ ref: any }} */ { ref })=>{
        if (ref !== taken && !ref.owner.destroyed)
        {
            taken = ref;
            probe.takeTexture(identify(ref.owner));
        }
    };
    /** @param {number} address @param {number} length */
    function takeUpAt(address, length){
        // cold: only while the writer waits for a refused lend.
        for (const ref of unplaced)
        {
            if (!ref.owner.destroyed && ref.owner.kept !== false)
            {
                put(ref);
            }
        }
        taken = null;
        placed.each(address, address + length, takeRange);
        taken = null;
    }
    takers?.add(takeUpAt);
    const byId = eight ? new Map() : null;
    let next = 0;
    /** @param {any} owner @param {string} kind @param {any} [make] */
    function resource(owner, kind, make){
        let ref = held.get(owner);
        if (ref)
        {
            return ref;
        }
        ref = { id: ++next, kind, owner, make, active: false };
        held.set(owner, ref);
        return ref;
    }
    /** @param {any} owner */
    function identify(owner){
        const ref = held.get(owner);
        if (!ref)
        {
            throw new Error('Unregistered D3D9 object ' + owner.constructor?.name);
        }
        if (!ref.active)
        {
            if (ref.parent)
            {
                identify(ref.parent);
                if (ref.active)
                {
                    return ref.id;
                }
            }
            ref.make?.(ref.id);
            ref.active = true;
            enlist(ref);
            byId?.set(ref.id, owner);
            if (ref.clears)
            {
                for (const [target, color] of ref.clears)
                {
                    probe.colorFill(identify(target), null, color);
                }
                ref.clears = null;
            }
        }
        return ref.id;
    }
    function sweep(){
        for (let at = live.length - 1; at >= 0; at--)
        {
            const ref = live[at];
            if (ref.owner.destroyed)
            {
                // Shader and declaration bindings do not own a COM reference.
                // Keep the active GPU object until it is unbound.
                const shader = ref.kind === 'VertexShader' || ref.kind === 'PixelShader';
                if ((shader && probe.boundShader(ref.kind === 'PixelShader') === ref.id)
                    || (ref.kind === 'VertexDeclaration' && probe.boundDeclaration() === ref.id))
                {
                    continue;
                }
                if (ref.active && ref.kind !== 'Default')
                {
                    probe['release'+ref.kind](ref.id);
                }
                if (ref.kind === 'Buffer')
                {
                    memory.release(ref.owner, ref.id);
                }
                images.delete(ref.id);
                strike(ref);
                unplaced.delete(ref);
                for (const range of ref.ranges ?? [])
                {
                    placed.remove(range);
                }
                byId?.delete(ref.id);
                held.delete(ref.owner);
            }
        }
    }
    /**
     * What the GPU drew into a target, brought to its place in the program's memory.
     *
     * @param {any} surface @param {any} [locked]  the same, where a lock asks
     * @returns {Promise<number>}
     */
    function bringTarget(surface, locked){
        /** @type {any} */
        const { desc } = describedAs(surface);
        return probe.readTarget(identify(surface), backend, desc.Width, desc.Height, locked,
            // cold: a whole picture read back, for which the program waits.
            (/** @type {Uint8Array} */ pixels)=>
                probe.writeTarget(pixels, guest, surface.base, desc)).then(()=>0);
    }
    const describedAs = (/** @type {any} */ surface)=>{
        const out = {};
        surface.GetDesc(out);
        return out;
    };
    /**
     * For lockable targets COM owns lock validation and the guest allocation,
     * but Rust's texture owns the pixels. Only wait when TargetPictures asked.
     *
     * @param {any} surface
     */
    function targetLocks(surface){
        const ref = held.get(surface);
        if (!backend || ref.locks)
        {
            return;
        }
        ref.locks = true;
        /** @type {any} */
        const desc = {};
        surface.GetDesc(desc);
        const { Width, Height, Format } = desc.desc;
        for (const name of ['LockRect', 'GetDC'])
        {
            const take = surface[name];
            surface[name] = function(/** @type {any[]} */ ...args){
                const result = take.apply(this, args);
                if (result !== 0 || !this.pixelsAsked)
                {
                    return result;
                }
                return bringTarget(this, this).catch((/** @type {any} */ error)=>{
                    this.pixelsLost();
                    throw error;
                });
            };
        }
        const unlock = surface.UnlockRect;
        surface.UnlockRect = function(){
            const write = this.locked && !(this.lockFlags & D3DLOCK.READONLY);
            const rect = this.lockRect;
            const result = unlock.call(this);
            if (result === 0 && write)
            {
                const x = rect?.left ?? 0, y = rect?.top ?? 0;
                const w = (rect?.right ?? Width) - x, h = (rect?.bottom ?? Height) - y;
                const address = this.base + y * this.pitch + x * FORMAT_INFO[Format].bytesPerPixel;
                const id = identify(this), { pitch } = this;
                const length = (h - 1) * pitch + w * FORMAT_INFO[Format].bytesPerPixel;
                // With the next work given the core, which the bytes are lent to: at the unlock
                // they are not here yet.
                const take = ()=>{
                    this.destroyed || probe.updateSurface(id, Format, x, y, w, h, guest, address,
                        pitch);
                };
                if (loans?.handed)
                {
                    const lent = ()=>loans.handed(address, length) !== HANDED.NONE;
                    probe.owed.push({ lent, take });
                }
                else
                {
                    take();
                }
            }
            return result;
        };
    }
    /** @type {any} */
    let chain;
    /** @param {number} i @param {any} out */
    const backAt = (i, out)=>eight ? device.GetBackBuffer(i, 0, out)
        : device.GetBackBuffer(0, i, 0, out);
    /** @param {any} settings */
    function defaults(settings){
        // Register implicit surfaces once, including a backbuffer without
        // auto depth. Neither getter is guaranteed to be called by the game.
        // Querying an existing surface must never rebind it to the device.
        const /** @type {any} */ color = {}, /** @type {any} */ depth = {};
        if (backAt(0, color) !== 0)
        {
            throw new Error('D3D9 device has no implicit backbuffer');
        }
        const rt = resource(color.surface, 'Default').id;
        // Direct3D 8 says it by a flag, as its presentation parameters have it.
        if (settings?.lockableBackBuffer
            || (eight && ((settings?.flags ?? 0) & D3DPRESENTFLAG.LOCKABLE_BACKBUFFER) !== 0))
        {
            targetLocks(color.surface);
        }
        color.surface.release();
        let ds = 0;
        if (device.GetDepthStencilSurface(depth) === 0)
        {
            ds = resource(depth.surface, 'Default').id;
            depth.surface.release();
        }
        probe.setDefaultSurfaces(rt, ds);
        chain = null;
        if (settings?.backBufferCount > 1)
        {
            chain = [rt];
            for (let i = 1; i < settings.backBufferCount; i++)
            {
                /** @type {any} */
                const following = {};
                if (backAt(i, following) !== 0)
                {
                    throw new Error('D3D9 device has no backbuffer ' + i);
                }
                backBuffer(following.surface);
                chain.push(identify(following.surface));
                following.surface.release();
            }
        }
    }
    defaults(parameters);
    /** @param {any} surface */
    function backBuffer(surface){
        /** @type {any} */
        const info = {};
        surface.GetDesc(info);
        const { Width, Height, Format } = info.desc;
        resource(surface, 'Surface', (/** @type {number} */ id)=>probe.createRenderTarget(id, Width, Height, Format));
        targetLocks(surface);
    }
    after(device, 'GetBackBuffer', (/** @type {any[]} */ ...args)=>{
        if (args[eight ? 0 : 1] !== 0)
        {
            backBuffer(args[eight ? 2 : 3].surface);
        }
    });
    after(device, 'CreateAdditionalSwapChain', (/** @type {any} */ _parameters, /** @type {any} */ out)=>{
        for (const surface of out.swapChain.backBuffers)
        {
            backBuffer(surface);
        }
    });
    /** @param {any} owner @param {string} kind @param {any} args */
    function buffer(owner, kind, args){
        resource(owner, 'Buffer', (/** @type {number} */ id)=>{
            probe['create'+kind](id, ...args);
            probe.storage(id, owner.base, 3);
            memory.add(id, owner.base, owner.length, true);
        });
        const id = identify(owner);
        memory.attach(probe, owner, id);
        // Dynamic buffers alone. A move in a run its record tells the core (`bindings.mjs`).
        owner.usage & 0x200 && ['AddStorage', 'Rename', 'DropStorage'].forEach((name, what)=>{
            owner[name] = function(/** @type {number} */ address){
                const said = Object.getPrototypeOf(this)[name].call(this, address);
                const at = what === 0 ? said : address;
                (what === 1 ? said === 0 : said) && probe.storage(id, at, what);
                said && what === 0 && memory.add(id, at, owner.length, false);
                said && what === 2 && memory.release({ storages: [at] }, id);
                return said;
            };
        });
    }
    for (const kind of ['VertexBuffer', 'IndexBuffer'])
    {
        after(device, 'Create'+kind, (/** @type {any} */ n, /** @type {number} */ usage, /** @type {number} */ fmt, /** @type {number} */ pool, /** @type {any} */ out)=>
            buffer(out.buffer, kind, [n, usage, fmt, pool]));
    }
    if (!eight)
    {
        installShaders();
    }
    function installShaders(){
        after(device, 'CreateVertexDeclaration', (
            /** @type {any} */ elements, /** @type {any} */ out)=>
        {
            const bytes = declaration(elements);
            resource(out.declaration, 'VertexDeclaration',
                (/** @type {number} */ id)=>probe.createVertexDeclaration(id, bytes));
            // At once, as a shader is known: pipelines are made for both before a draw binds them.
            identify(out.declaration);
        });
        for (const kind of ['VertexShader', 'PixelShader'])
        {
            after(device, 'Create'+kind, (/** @type {any} */ _tokens, /** @type {any} */ out)=>{
                const shader = out.shader;
                probe.knowShader(shader.tokens);
                resource(shader, kind, (/** @type {number} */ id)=>
                    probe['create'+kind](id, shader.tokens, 0));
            });
        }
    }
    /**
     * @param {any} owner @param {any} kind @param {any} args @param {number} w
     * @param {number} h @param {number} depth @param {any} format
     */
    function texture(owner, kind, args, w, h, depth, format){
        // SYSTEMMEM and never-bound resources must participate as well.
        if (probe.mergeDirty)
        {
            owner.useDirtyMerger(probe.mergeDirty);
        }
        let lod = 0;
        /** @type {any[]} */
        const spans = [];
        if (owner.autoGen)
        {
            // The filter is sampled when generating, not when requesting mips.
            args.push(()=>owner.GetAutoGenFilterType());
            owner.GenerateMipSubLevels = ()=>{
                if (ref.active)
                {
                    probe.generateMipSubLevels(ref.id);
                }
            };
        }
        owner.PreLoad = ()=>owner.pool === D3DPOOL.SYSTEMMEM || probe.preload(identify(owner));
        const image = { owner, format, w, h, depth, spans };
        const ref = resource(owner, 'Texture', (/** @type {number} */ id)=>{
            images.set(id, image);
            probe['create'+kind](id, ...args);
            if (owner.volume)
            {
                // Both entry points call the very same level's UnlockBox.
                // Attach once per level, only after this texture has a GPU copy.
                for (let level = 0; level < owner.levels; level++)
                {
                    const volume = volumeSpan(owner, spans, level).volume;
                    const unlock = volume.UnlockBox;
                    volume.UnlockBox = function(){
                        const flags = volume.lockFlags;
                        const result = unlock.call(this);
                        if (result === 0 && !keepsCopy(flags))
                        {
                            dirty(level);
                        }
                        return result;
                    };
                }
            }
            if (lod)
            {
                probe.setLOD(id, lod);
            }
        });
        // A refusal can arrive before the first binding. Track the owner until release
        // without allocating a GPU image or visiting the live textures twice per present.
        if (takers && owner.pool !== D3DPOOL.SYSTEMMEM && !(owner.usage & 3))
        {
            ref.image = image;
            enlist(ref);
            unplaced.add(ref);
        }
        /** @param {number} level @param {any} [rect] */
        const dirty = (level, face = 0, rect, fromTop = false)=>{
            if (ref.active)
            {
                probe.invalidateTexture(ref.id, level, face, rect, fromTop);
            }
        };
        const set = owner.SetLOD;
        owner.SetLOD = function(/** @type {any} */ value){
            const previous = set.call(this, value);
            lod = this.GetLOD();
            if (ref.active && previous !== lod)
            {
                probe.setLOD(ref.id, lod);
            }
            return previous;
        };
        /** @param {number} face @param {number} level @param {any} out */
        function levelOf(face, level, out){
            // A texture's surface is one for the level's life, and has all this already.
            if (held.get(out.surface)?.parent !== owner)
            {
                enrol(face, level, out.surface);
            }
        }
        /** @param {number} face @param {number} level @param {any} surface */
        function enrol(face, level, surface){
            const sub = resource(surface, 'Surface',
                (/** @type {number} */ id)=>probe.getSurfaceLevel(id, ref.id, level, face));
            sub.parent = owner;
            sub.touched = ()=>dirty(level, face);
        }
        /** @param {any} flags */
        const keepsCopy = flags=>owner.pool === D3DPOOL.MANAGED
            && (flags & (D3DLOCK.READONLY | D3DLOCK_NO_DIRTY_UPDATE)) !== 0;
        /** @param {any} _area */
        function markChain(_area, face = 0){
            // COM still records the region for future UpdateTexture calls.
            // Rust already applied this packet's marks ahead of its draws.
            if (owner.pool === D3DPOOL.MANAGED && !owner.volume && probe.managedRegionApplied)
            {
                return;
            }
            if (ref.active)
            {
                for (let level = 0; level < owner.levels; level++)
                {
                    dirty(level, face, owner.volume ? null : _area, true);
                }
            }
        }
        if (owner.volume)
        {
            after(owner, 'AddDirtyBox', markChain);
            return;
        }
        // LockRect on the texture can be paired with UnlockRect on a surface
        // and vice versa. The COM lock table reports either route exactly once.
        owner.watchUnlocks((/** @type {number} */ place, /** @type {any} */ flags, /** @type {any} */ rect)=>{
            if (!keepsCopy(flags))
            {
                dirty(place % owner.levels, Math.floor(place / owner.levels), rect);
            }
        });
        after(owner, 'AddDirtyRect', markChain);
        if (kind === 'CubeTexture')
        {
            after(owner, 'GetCubeMapSurface', levelOf);
        }
        else
        {
            after(owner, 'GetSurfaceLevel', (/** @type {number} */ level, /** @type {any} */ out)=>levelOf(0, level, out));
        }
    }
    after(device, eight ? 'ResourceManagerDiscardBytes' : 'EvictManagedResources', ()=>{
        // Keep texture and view identities. Mark all mips, including those
        // below the current LOD, to reload their guest bytes on next use.
        for (const [id, image] of images)
        {
            const owner = image.owner;
            if (image.plain || owner.destroyed || owner.pool !== D3DPOOL.MANAGED)
            {
                continue;
            }
            for (let face = 0; face < (owner.cube ? 6 : 1); face++)
            {
                for (let level = 0; level < owner.levels; level++)
                {
                    probe.invalidateTexture(id, level, face);
                }
            }
        }
    });
    after(device, 'CreateTexture', (/** @type {number} */ w, /** @type {number} */ h, /** @type {any} */ n, /** @type {any} */ use, /** @type {number} */ fmt, /** @type {number} */ pool, /** @type {any} */ out)=>
        texture(out.texture, 'Texture', [w, h, out.texture.levels, use, fmt, pool], w, h, 1, fmt));
    after(device, 'CreateCubeTexture', (/** @type {number} */ w, /** @type {any} */ n, /** @type {any} */ use, /** @type {number} */ fmt, /** @type {number} */ pool, /** @type {any} */ out)=>
        texture(out.texture, 'CubeTexture', [w, out.texture.levels, use, fmt, pool], w, w, 1, fmt));
    after(device, 'CreateVolumeTexture', (/** @type {number} */ w, /** @type {number} */ h, /** @type {any} */ z, /** @type {any} */ n, /** @type {any} */ use, /** @type {number} */ fmt, /** @type {number} */ pool, /** @type {any} */ out)=>
        texture(out.texture, 'VolumeTexture', [w, h, z, out.texture.levels, use, fmt, pool],
            w, h, z, fmt));
    for (const kind of ['RenderTarget', 'DepthStencilSurface'])
    {
        const index = kind === 'RenderTarget' ? 4 : 3;
        after(device, 'Create'+kind, (/** @type {any[]} */ ...args)=>{
            resource(args[index].surface, 'Surface',
                (/** @type {number} */ id)=>probe['create'+kind](id, args[0], args[1], args[2], args[3]));
            if (kind === 'RenderTarget' && args[3])
            {
                targetLocks(args[index].surface);
            }
        });
    }
    after(device, eight ? 'CreateImageSurface' : 'CreateOffscreenPlainSurface',
        (/** @type {any[]} */ ...args)=>plainSurface(args[0], args[1], args[2],
            eight ? D3DPOOL.SYSTEMMEM : args[3], args[eight ? 3 : 4]));
    /** @param {number} w @param {number} h @param {number} format
     * @param {number} pool @param {any} out */
    function plainSurface(w, h, format, pool, out){
        const owner = out.surface;
        const ref = resource(owner, 'Surface', (/** @type {number} */ id)=>{
            images.set(id, { owner, format, w, h, depth: 1, spans: [], plain: true });
            probe.createOffscreenPlainSurface(id, w, h, format, pool);
        });
        ref.dirty = ()=>{
            if (ref.active)
            {
                probe.invalidatePlainSurface(ref.id);
            }
        };
        after(owner, 'UnlockRect', ref.dirty);
    }
    if (!eight)
    {
        installSurfaceUpdates();
    }
    function installSurfaceUpdates(){
        // The COM layer validates the pools, translates the source address and
        // maintains guest storage. Mirror its accepted move before that lend ends.
        const copySurface = device.UpdateSurface;
        device.UpdateSurface = function(/** @type {any} */ source, /** @type {any} */ rect,
            /** @type {any} */ target, /** @type {any} */ point, /** @type {any} */ out = {})
        {
            const result = copySurface.call(this, source, rect, target, point, out);
            if (result === 0)
            {
                /** @type {any} */
                const info = {};
                source.GetDesc(info);
                const { Width, Height, Format } = info.desc;
                // One into a texture with no storage was taken from its source (`takeFrom`).
                const move = out.moves[0];
                if (!move)
                {
                    return result;
                }
                probe.updateSurface(identify(target), Format, point?.x ?? 0, point?.y ?? 0,
                    rect ? rect.right - rect.left : Width, rect ? rect.bottom - rect.top : Height,
                    // D3D9 playback lends the rows the recording wrote, not the
                    // source which the application is free to reuse immediately.
                    guest, replayed ? move.to : move.from,
                    replayed ? move.toPitch : move.fromPitch);
            }
            return result;
        };
        after(device, 'ColorFill', (/** @type {any} */ target, /** @type {any} */ rect,
            /** @type {any} */ color)=>
        {
            // A whole clear replaces all earlier contents until the first GPU use.
            const item = held.get(target);
            // Plain surfaces have already been filled in guest memory by COM,
            // including DXT blocks. Fetch them only if a GPU copy reads them.
            if (item?.dirty)
            {
                item.dirty();
                return;
            }
            const parent = held.get(item?.parent) ?? item;
            if (!rect && parent && !parent.active && parent.kind !== 'Default')
            {
                (parent.clears ??= new Map()).set(target, color);
                return;
            }
            probe.colorFill(identify(target), rect, color);
        });
    }
    after(device, 'Clear', (/** @type {number} */ count, /** @type {any} */ rects, /** @type {number} */ flags, /** @type {number} */ color, /** @type {number} */ depth, /** @type {number} */ stencil)=>{
        // Keep the COM validation and translate direct clears to ordinary ring records.
        if (rects && !count)
        {
            return;
        }
        const { input } = probe;
        const words = new Uint32Array(input.buffer, input.byteOffset, input.byteLength / 4);
        const floats = new Float32Array(input.buffer, input.byteOffset, 8);
        const total = rects ? Math.min(count, rects.length) : 0;
        for (let first = 0; first < Math.max(total, 1); first += 64)
        {
            const n = Math.min(total-first, 64);
            words.set([commandSlot('Clear'), 32 + n*16, n, Number(!!rects),
                flags & 7, color, 0, stencil]);
            floats[6] = depth;
            for (let j = 0; j < n; j++)
            {
                const r = rects[first+j];
                words.set([r.x1, r.y1, r.x2, r.y2], 8 + 4*j);
            }
            if (probe.replay(words[1]) !== 1)
            {
                throw new Error('Expected one direct D3D9 Clear');
            }
        }
    });
    if (eight)
    {
        const copyRects = device.CopyRects;
        device.CopyRects = function(/** @type {any} */ source, /** @type {any} */ rects,
            /** @type {number} */ count, /** @type {any} */ target, /** @type {any} */ points,
            /** @type {any} */ out = {})
        {
            const result = copyRects.call(this, source, rects, count, target, points, out);
            if (result !== 0)
            {
                return result;
            }
            if (!out.moves?.length)
            {
                copied(source, rects, count, target, points);
                return result;
            }
            // Bytes are moved in the program's memory: what the core has of the destination is
            // old, and a target's own have to come there from the GPU first.
            const into = held.get(target);
            (into?.dirty ?? into?.touched)?.();
            return out.readBack ? bringTarget(source).catch((/** @type {any} */ error)=>{
                device.pictureLost(source);
                throw error;
            }) : result;
        };
        /** @param {any} source @param {any} rects @param {number} count @param {any} target
         * @param {any} points */
        const copied = (source, rects, count, target, points)=>{
            if (!count || !rects || !points)
            {
                stretch(source, null, target, null, 0);
                return;
            }
            for (let i = 0; i < count; i++)
            {
                const r = rects[i], p = points[i];
                stretch(source, r, target, { left: p.x, top: p.y,
                    right: p.x + r.right - r.left, bottom: p.y + r.bottom - r.top }, 0);
            }
        };
    }
    else
    {
        after(device, 'StretchRect', stretch);
    }
    /** @param {any} source @param {any} area @param {any} target
     * @param {any} region @param {number} filter */
    function stretch(source, area, target, region, filter){
        const item = held.get(target);
        if (item?.dirty)
        {
            // COM moved the guest bytes between offscreen plain surfaces.
            item.dirty();
            return;
        }
        // A direct COM call has already passed the device's validation.
        // Resolve both lazy resources before taking a view of growable memory.
        const src = identify(source), dst = identify(target);
        const { input } = probe;
        const words = new Uint32Array(input.buffer, input.byteOffset, 15);
        words[0] = commandSlot('StretchRect');
        words[1] = area || region ? 60 : 28;
        words[2] = src;
        words[3] = area ? 1 : 0;
        words[4] = dst;
        words[5] = region ? 1 : 0;
        words[6] = filter;
        if (area || region)
        {
            writeRect(words, 7, area);
            writeRect(words, 11, region);
        }
        if (probe.replay(words[1]) !== 1)
        {
            throw new Error('Expected one direct D3D9 StretchRect');
        }
    }
    /**
     * @param {number} w @param {number} h @param {any} autoDepth @param {any} [autoDepthFormat]
     * @param {any} [settings]
     */
    function reset(w, h, autoDepth, autoDepthFormat, settings){
        sweep();
        probe.reset(w, h, autoDepth, device.extended, autoDepthFormat);
        defaults(settings);
    }
    function rotate(){
        if (chain)
        {
            probe.rotateBackBuffers(chain);
        }
    }
    /**
     * A volume populated by UpdateTexture may never have been locked by the
     * guest. Its existing COM level owns both the address and the real pitches.
     *
     * @param {any} owner @param {any} spans @param {number} level
     */
    function volumeSpan(owner, spans, level){
        if (!spans[level])
        {
            /** @type {any} */
            const out = {};
            if (owner.GetVolumeLevel(level, out) !== 0)
            {
                throw new Error('D3D9 volume level unavailable');
            }
            const v = out.volume;
            spans[level] = { volume: v, at: v.base, pitch: v.rowPitch, slicePitch: v.slicePitch };
            v.release();
        }
        return spans[level];
    }
    // UpdateTexture writes guest memory without going through a destination
    // lock. Invalidate only the levels hit by the device's actual copy list.
    const update = device.UpdateTexture;
    device.UpdateTexture = function(/** @type {any} */ source, /** @type {any} */ target, /** @type {any} */ out = {}){
        const result = update.call(this, source, target, out);
        if (result !== 0 || !out.moves?.length)
        {
            return result;
        }
        const ref = held.get(target);
        if (!ref?.active)
        {
            if (!replayed || !loans?.handed || !ref)
            {
                return result;
            }
            identify(target);
        }
        const image = images.get(ref.id);
        const { depth, spans } = image;
        if (!target.volume)
        {
            // Guest allocations and pitch belong to COM. Resolve each face
            // only once, then let Rust map every move to its mip rectangle.
            if (!image.layout)
            {
                const count = target.levels * (target.cube ? 6 : 1);
                // Addresses, which 32 bits do not hold in a 64-bit process.
                const layout = new Float64Array(2 * count);
                for (let i = 0; i < count; i++)
                {
                    const level = i % target.levels;
                    layout[i*2] = target.levelBase(Math.floor(i / target.levels), level);
                    layout[i*2+1] = target.levelPitch(level);
                }
                image.layout = layout;
            }
            probe.invalidateMoves(ref.id, image.layout, out.moves);
            if (replayed && loans?.handed)
            {
                probe.takeMoves(ref.id);
            }
            return result;
        }
        // A volume can have one move per slice. Its upload is still 3D.
        for (let level = 0; level < target.levels; level++)
        {
            const span = volumeSpan(target, spans, level);
            const size = span.slicePitch * levelExtent(depth, level);
            for (const move of out.moves)
            {
                if (move.to >= span.at && move.to - span.at < size)
                {
                    probe.invalidateTexture(ref.id, level, 0);
                    break;
                }
            }
        }
        if (replayed && loans?.handed)
        {
            probe.takeMoves(ref.id);
        }
        return result;
    };
    // Only the synchronous upload may reuse these bytes. A contiguous lend
    // stays in place. Do not retain oversized one-off surfaces between draws.
    /** @type {any} */
    let upload;
    /** @param {number} length */
    function scratch(length){
        if (length > 1024 * 1024)
        {
            return undefined;
        }
        if (!upload || upload.length < length)
        {
            upload = new Uint8Array(length);
        }
        return upload.length === length ? upload : upload.subarray(0, length);
    }
    /** @param {number} id @param {number} level */
    function readTexture(id, level, face = 0, left = 0, top = 0, across = 0, rowsInPart = 0,
        immediate = false)
    {
        const reuse = immediate ? scratch : undefined;
        const { owner, format, w, h, depth, spans, plain } = images.get(id);
        const width = levelExtent(w, level);
        const height = levelExtent(h, level);
        const size = surfaceBytes(format, width, height);
        const z = levelExtent(depth, level);
        if (owner.kept === false)
        {
            // Asking where it lies would give it storage.
            return null;
        }
        const base = plain ? owner.base : owner.volume ? volumeSpan(owner, spans, level).at
            : owner.levelBase(face, level);
        if (!base)
        {
            return null;
        }
        const pitch = plain ? owner.pitch : owner.volume ? spans[level].pitch
            : owner.levelPitch(level);
        const slicePitch = spans[level]?.slicePitch ?? size;
        // Row spacing includes padding, but the last texel ends the lend.
        /** @type {any} */
        const info = FORMAT_INFO[format];
        if (immediate && loans?.handed && !plain)
        {
            return { base, pitch, slicePitch, loans, reuse };
        }
        if (across)
        {
            // Keep the source stride. WebGPU and the decoder both consume
            // rows from a single view, excluding the last row's padding.
            const unit = info.bytesPerPixel;
            const start = base + top * pitch + left * unit;
            const row = across * unit;
            const bytes = guest.view(start, (rowsInPart - 1) * pitch + row, pitch, row, reuse);
            return { bytes, pitch };
        }
        const rows = Math.ceil(height / (info.blockSize ?? 1));
        const last = info.blockBytes ? Math.ceil(width / info.blockSize)*info.blockBytes
            : width*info.bytesPerPixel;
        const bytes = guest.view(base, slicePitch*(z-1) + pitch*(rows-1) + last, 0, 0, reuse);
        return { bytes, pitch, slicePitch };
    }
    /**
     * An update into a texture with no storage of its own (`LevelsUpdate`).
     *
     * @param {{ count: number, written: any[], moves: any[], parts: any[] }} update
     */
    function takeFrom({ count, written, moves, parts }){
        for (let k = 0; k < count; k++)
        {
            const { container, place } = written[k];
            probe.takeFrom(identify(container), place % container.levels,
                Math.floor(place / container.levels), parts[k], moves[k], guest, scratch);
        }
    }
    device.drawnBy = { takeFrom };
    return { identify, sweep, readTexture, reset, rotate,
        resolve: (id = 0)=>byId?.get(id),
        close(){
            takers?.delete(takeUpAt);
        },
        /** @param {any} surface */
        written(surface){
            surface.noteWritten(null);
            held.get(surface)?.dirty?.();
        } };
}
