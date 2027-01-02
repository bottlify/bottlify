/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device that draws nothing keeps of its resources: the bytes a map hands out, a copy moves
 * and an update writes. It is the program's side of a device drawn elsewhere (`remote/d3d10.js`),
 * which keeps only what the program maps, in the program's own memory, and says what of it the side
 * that draws is to read; or a run with no GPU, which keeps all of them.
 */

import { verifyGuestRange } from '../../../system/port.js';
import {
    ByteWindow, GuestSpan, noteRead, putBytes, putRows, viewOf as spanOf,
} from '../internal/guest-span.js';
import { WRITTEN_SPANS, unsentOf, writtenSpans } from '../webgpu/internal/changed.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_RESOURCE_DIMENSION, D3D10_RESOURCE_MISC,
    D3D10_USAGE, D3D11_RESOURCE_MISC, FORMAT_INFO, formatPitch,
} from './constants.js';
import { textureStorage } from './gpuformats.js';
import { createHeldByHolder, heldKind } from './held-bytes.js';
import { clearElement } from './uavclear.js';
import { levelExtent } from './validity.js';

const { BUFFER, TEXTURE1D, TEXTURE3D } = D3D10_RESOURCE_DIMENSION;
/** The most bytes on their way at once. */
const PASSING_BYTES = 4 << 20;

/**
 * Guest memory for the bytes of the resources a program maps (`render.js` says what each is).
 *
 * @typedef {{ memory: Port, unseen?: Port, allocate: (bytes: number) => number,
 *     free?: (address: number) => void, watchWrites?: (address: number, length: number) => any,
 *     promised?: (of: object, address: number, length: number, noOverwrite: boolean) => void,
 *     reading?: (address: number, length: number) => boolean, playedFirst?: () => void,
 *     keeps?: (address: number) => void }} GuestStorage
 */
/** @typedef {import('../../../system/port.js').Port} Port */
/** @typedef {{ left: number, top: number, front: number, right: number, bottom: number,
 *     back: number }} Box */
/** @typedef {{ pSysMem: any, SysMemPitch?: number, SysMemSlicePitch?: number }} SubresourceData */
/** @typedef {{ offset: number, rowPitch: number, depthPitch: number, width: number,
 *     height: number, depth: number, rows: number }} LevelGeometry  rows of blocks, in bytes */

/** Whether the program can map a resource. @param {any} resource */
const mappable = ({ desc })=>desc.CPUAccessFlags !== 0;
/** Whether the program fills it and copies out of it, and never reads it: its bytes stay where it
 * writes them (`lent`), and a copy takes them from there. @param {any} desc */
const writtenAlone = desc=>desc.Usage === D3D10_USAGE.STAGING
    && desc.CPUAccessFlags === D3D10_CPU_ACCESS.WRITE;
/** Whether the program's side keeps a buffer's bytes: what is mapped, constants, and the counts of
 * an indirect draw, which are read there. @param {any} resource */
const keptBuffer = resource=>mappable(resource)
    || (resource.desc.BindFlags & D3D10_BIND.CONSTANT_BUFFER) !== 0
    || ((resource.desc.MiscFlags11 ?? 0) & D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS) !== 0;
/** @param {any} resource */
const isBuffer = resource=>resource.dimension === BUFFER;

/** A box as the bytes are laid, written over at each copy: what is read, and where it goes. */
const REGION = { left: 0, top: 0, front: 0, rowBytes: 0, rows: 0, depth: 0 };
const PLACE = { ...REGION };

/**
 * A box in texels as the bytes are laid: whole blocks, a row in bytes, clipped to its level.
 *
 * @param {typeof REGION} into @param {{ blockEdge: number, texelBytes: number }} layout
 * @param {LevelGeometry} geometry @param {number} x @param {number} y @param {number} front
 * @param {number} right @param {number} bottom @param {number} back
 */
const blocksInto = (into, layout, geometry, x, y, front, right, bottom, back)=>{
    const { blockEdge: edge, texelBytes } = layout;
    const left = Math.floor(x / edge);
    into.left = left * texelBytes;
    into.top = Math.floor(y / edge);
    into.front = front;
    into.rowBytes = Math.max(0, Math.ceil(Math.min(right, geometry.width) / edge) - left)
        * texelBytes;
    into.rows = Math.max(0, Math.ceil(Math.min(bottom, geometry.height) / edge) - into.top);
    into.depth = Math.max(0, Math.min(back, geometry.depth) - front);
    return into;
};
/** @param {{ blockEdge: number, texelBytes: number }} layout @param {LevelGeometry} geometry
 * @param {Box | null} box  null for all of it */
const regionOf = (layout, geometry, box)=>(box
    ? blocksInto(REGION, layout, geometry, box.left, box.top, box.front, box.right, box.bottom,
        box.back)
    : blocksInto(REGION, layout, geometry, 0, 0, 0, geometry.width, geometry.height,
        geometry.depth));

/**
 * @param {{ guest?: GuestStorage, side?: 'recorded' | 'played',
 *     holds?: (name: string, length: number, whole?: boolean, least?: number)
 *         => import('../../cache/scratch.js').Held,
 *     compressedTextures?: boolean, astcTextures?: boolean, formatsTier1?: boolean,
 *     rg11b10Renderable?: boolean,
 *     divergence?: (api: string, detail: string, severity?: 'loss') => void }} services
 *     `holds`: where bytes are held for a resource's life, the run's cache
 */
export function createKept({ guest, side, holds, compressedTextures = false, astcTextures = false,
    formatsTier1 = true, rg11b10Renderable = true, divergence })
{
    if (!holds)
    {
        throw new TypeError('what keeps resources is handed its holds in the run\'s cache');
    }
    const recorded = side === 'recorded';
    const formats = { compressed: compressedTextures, astc: astcTextures, depth32Stencil: true,
        formatsTier1, rg11b10Renderable, sixteenBitStandIn: false };
    const asTexels = { ...formats, compressed: false, astc: false };
    /** Said once per distinct detail. */
    const reported = new Set();
    /** @param {string} detail */
    const diverge = detail=>{
        if (divergence && !reported.has(detail))
        {
            reported.add(detail);
            divergence('Direct3D 10', detail);
        }
    };
    /** @param {string} detail */
    const lose = detail=>divergence?.('Direct3D 10', `lost: ${detail}`, 'loss');
    /** @type {WeakMap<object, any>} */
    const backings = new WeakMap();
    /** Every object that keeps a resource's bytes alive, one count of its backing each.
     * @type {WeakSet<object>} */
    const holders = new WeakSet();
    const heldBy = createHeldByHolder();
    let next = 1;
    let frames = 0;

    /** How a resource's bytes are laid: rows of blocks, every level of a slice and then the next
     * slice, as a map hands them out. @param {any} resource */
    const layoutOf = ({ desc, dimension })=>{
        if (dimension === BUFFER)
        {
            const bytes = desc.ByteWidth;
            // cold: as a resource is made.
            return { format: null, storage: null, texelBytes: 1, blockEdge: 1, sliceBytes: bytes,
                slices: 1, levels: [{ offset: 0, rowPitch: bytes, depthPitch: bytes, width: bytes,
                    height: 1, depth: 1, rows: 1 }] };
        }
        const volume = dimension === TEXTURE3D;
        const shared = ((desc.MiscFlags ?? 0) & (D3D10_RESOURCE_MISC.SHARED
            | D3D10_RESOURCE_MISC.SHARED_KEYEDMUTEX)) !== 0;
        // What the side that draws keeps it as, which the report tells its bytes apart by.
        const storage = textureStorage(desc.Format, desc.BindFlags,
            (volume && !compressedTextures) || (astcTextures && shared) ? asTexels : formats);
        const info = FORMAT_INFO[desc.Format];
        let offset = 0;
        /** @type {LevelGeometry[]} */
        const levels = [];
        for (let level = 0; level < desc.MipLevels; level++)
        {
            const width = levelExtent(desc.Width, level);
            const height = dimension === TEXTURE1D ? 1 : levelExtent(desc.Height, level);
            const depth = volume ? levelExtent(desc.Depth, level) : 1;
            const { rowPitch, rows } = formatPitch(desc.Format, width, height);
            const depthPitch = rowPitch * rows;
            levels.push({ offset, rowPitch, depthPitch, width, height, depth, rows });
            offset += depthPitch * depth;
        }
        // cold: as a resource is made.
        return { format: storage ? storage.format : null, storage, levels, sliceBytes: offset,
            texelBytes: info ? info.bytesPerPixel : 4, blockEdge: info ? info.blockEdge : 1,
            slices: volume ? 1 : desc.ArraySize };
    };

    /** A storage at a place, and the watch over the program's writes there.
     * @param {number} base @param {number} length */
    const watchedAt = (base, length)=>{
        const watch = guest?.watchWrites?.(base, length) ?? null;
        // cold: as a resource is given its place.
        return { base, tracked: watch ? { watch, dirty: unsentOf(watch, base, length) } : null };
    };
    /**
     * The guest memory a dynamic or a staging resource keeps its bytes in; null for any other, or
     * where there is none to have. A dynamic buffer may be given more (`addStorages`), which the
     * guest's map moves it between: `base` and `tracked` are of the one it is on.
     *
     * @param {any} desc @param {number} length
     */
    const guestStorageOf = (desc, length)=>{
        if (!guest || (desc.CPUAccessFlags ?? 0) === 0 || length === 0
            || (desc.Usage !== D3D10_USAGE.DYNAMIC && desc.Usage !== D3D10_USAGE.STAGING))
        {
            return null;
        }
        const base = guest.allocate(length);
        if (!base)
        {
            return null;
        }
        const storage = watchedAt(base, length);
        ((writtenAlone(desc) && guest.unseen) || guest.memory).fill(storage.base, 0, length);
        // cold: as a resource is made.
        return { base, tracked: storage.tracked, length, storages: new Map([[base, storage]]),
            blocks: [base] };
    };
    /** These are no writes of the program's. @param {any} backing */
    const seen = ({ guest: { tracked, length } })=>tracked && writtenSpans(tracked, 0, length);

    /** @param {any} resource @param {boolean} [given]  the program is giving it first bytes */
    const backingOf = (resource, given = false)=>backings.get(resource)
        ?? backingMade(resource, given);
    /** @param {any} resource @param {boolean} given */
    const backingMade = (resource, given)=>{
        const { desc } = resource;
        const layout = layoutOf(resource);
        const length = layout.sliceBytes * layout.slices;
        const kind = heldKind(resource, layout, given);
        /** @type {import('../../cache/scratch.js').Held | null} */
        let held = null;
        let forgotten = false;
        const place = guestStorageOf(desc, length);
        /** @type {any} */
        const backing = {
            id: next++, layout, size: length, guest: place, holders: 0,
            /** Written by the program alone, and read where it is by a copy out of it, until
             * something is copied into it (`keepHere`). */
            lent: place !== null && writtenAlone(desc),
            /** Whether its bytes lie in the program's memory and nowhere else. */
            inGuest: place !== null && (recorded || writtenAlone(desc)),
            /** Whether the GPU's own are on their way there, till the program has mapped it. */
            due: false,
            /** Whether they are the other side's alone. */
            unkept: recorded && !(isBuffer(resource) ? keptBuffer : mappable)(resource),
            /** Whether the bytes here are newer than the program's. */
            hostNewer: false,
            get looked(){
                return held !== null;
            },
            /** Its bytes here, held from the first look at them. */
            get bytes(){
                this.lent && keepHere(this);
                if (!held)
                {
                    forgotten && lose('the bytes of a resource the program let go of are read'
                        + ' again: they are zeros');
                    held = holds(`d3d10/resource/${kind}`, length);
                    held.until(this);
                    heldBy.held(this, kind, length);
                }
                return held.bytes;
            },
            /** Nothing reaches them any more. */
            forget(){
                if (held)
                {
                    held.release();
                    heldBy.letGo(this);
                }
                held = null;
                forgotten = true;
            },
        };
        backings.set(resource, backing);
        return backing;
    };

    /** A call that finds no room is lost, and said; any other failure goes on.
     * @param {string} what  the call @param {any} e @returns {false} */
    const lostFor = (what, e)=>{
        if (e?.name !== 'NoRoom')
        {
            throw e;
        }
        lose(`${what} does nothing: ${e}`);
        return false;
    };
    /** Whether a resource has its bytes, held now where nothing looked at them before.
     * @param {any} resource @param {string} what  the call */
    const hasBytes = (resource, what)=>{
        try
        {
            return backings.get(resource)?.looked === true || Boolean(backingOf(resource).bytes);
        }
        catch (e){
            return lostFor(what, e);
        }
    };

    /** @param {any} resource @param {number} subresource @returns {LevelGeometry} */
    const levelOf = (resource, subresource)=>
        backingOf(resource).layout.levels[subresource % resource.desc.MipLevels];
    /** Where a subresource is in its resource's bytes. @param {any} resource
     * @param {number} subresource */
    const startOf = (resource, subresource)=>
        Math.floor(subresource / resource.desc.MipLevels) * backingOf(resource).layout.sliceBytes
            + levelOf(resource, subresource).offset;
    /** @param {any} resource @param {number} subresource */
    const lengthOf = (resource, subresource)=>{
        const { depthPitch, depth } = levelOf(resource, subresource);
        return depthPitch * depth;
    };
    /** Bytes of a resource where the program writes them.
     * @param {any} backing @param {number} at @param {number} length */
    const spanIn = (backing, at, length)=>new GuestSpan(
        /** @type {GuestStorage} */ (guest).memory, backing.guest.base + at, length);
    /** A subresource's bytes, where they lie. @param {any} resource @param {number} subresource */
    const subresourceBytes = (resource, subresource)=>{
        const backing = backingOf(resource);
        const at = startOf(resource, subresource);
        const length = lengthOf(resource, subresource);
        // cold: few are kept outside the program's memory and read by a part.
        return backing.lent ? spanIn(backing, at, length) : backing.bytes.subarray(at, at + length);
    };

    /** @param {any} backing @param {Uint8Array} bytes  its own here, about to be written: a map
     * puts them where the program reads them first */
    const writtenIn = (backing, bytes)=>{
        backing.hostNewer = backing.guest !== null;
        return bytes;
    };
    /** A subresource's bytes to be written, and no others. @param {any} resource
     * @param {number} subresource */
    const writtenHere = (resource, subresource)=>writtenIn(backingOf(resource),
        /** @type {Uint8Array} */ (subresourceBytes(resource, subresource)));

    /** What a map hands out: an address, the bytes here put there first where they are newer.
     * @param {any} backing @param {number} at */
    const guestMapped = (backing, at)=>{
        if (backing.hostNewer)
        {
            backing.hostNewer = false;
            /** @type {GuestStorage} */ (guest).memory.setBytes(backing.guest.base, backing.bytes);
            seen(backing);
        }
        return backing.guest.base + at;
    };
    /**
     * The program's bytes put where a map finds them, some rows at a time.
     *
     * @param {any} backing @param {number} at @param {LevelGeometry} geometry
     * @param {any} data @param {number} pitch @param {number} slicePitch
     */
    const guestGiven = (backing, at, geometry, data, pitch, slicePitch)=>{
        const { memory, unseen = memory, keeps } = /** @type {GuestStorage} */ (guest);
        const into = backing.lent ? unseen : memory;
        backing.lent && data instanceof GuestSpan && keeps?.(data.address);
        const { rowPitch, depthPitch } = geometry;
        const room = holds('d3d10/passing', Math.min(geometry.rows,
            Math.max(1, Math.floor(PASSING_BYTES / rowPitch))) * rowPitch, true, rowPitch);
        const most = Math.floor(room.bytes.length / rowPitch);
        try
        {
            for (let z = 0; z < geometry.depth; z++)
            {
                for (let row = 0; row < geometry.rows; row += most)
                {
                    const rows = Math.min(most, geometry.rows - row);
                    putRows(room.bytes, 0, rowPitch, data, z * slicePitch + row * pitch, pitch,
                        rowPitch, rows);
                    into.setBytes(backing.guest.base + at + z * depthPitch + row * rowPitch,
                        room.bytes, 0, rows * rowPitch);
                }
            }
        }
        finally
        {
            room.release();
        }
        seen(backing);
    };
    /** What the program wrote of a part of a resource since the last look, in `WRITTEN_SPANS`: how
     * many numbers. All of it with no watch.
     * @param {any} backing @param {number} at @param {number} length */
    const guestSpans = ({ guest: { tracked } }, at, length)=>{
        if (tracked)
        {
            return writtenSpans(tracked, at, at + length);
        }
        WRITTEN_SPANS[0] = at;
        WRITTEN_SPANS[1] = at + length;
        return 2;
    };
    /** The same taken into the bytes here. @param {any} backing @param {number} at
     * @param {number} length */
    const takeWritten = (backing, at, length)=>{
        const count = guestSpans(backing, at, length);
        for (let index = 0; index < count; index += 2)
        {
            const start = WRITTEN_SPANS[index];
            const end = WRITTEN_SPANS[index + 1];
            /** @type {GuestStorage} */ (guest).memory.snapshot(backing.guest.base + start,
                // cold: what a recorded device's program maps lies in its memory alone.
                end - start, backing.bytes.subarray(start, end));
        }
    };
    /** Bytes that were the program's alone taken as the device's: something else is to write the
     * resource, which the program never reads. @param {any} backing */
    const keepHere = backing=>{
        if (!backing.lent)
        {
            return;
        }
        backing.lent = false;
        const all = spanIn(backing, 0, backing.guest.length);
        seen(backing);
        if (recorded)
        {
            noteRead(all);
            return;
        }
        backing.inGuest = false;
        putBytes(backing.bytes, 0, all);
    };
    /** Whether a staging resource's bytes lie with the program alone. @param {any} resource
     * @param {any} backing */
    const stagedHere = (resource, backing)=>backing.inGuest && backing.guest !== null
        && resource.desc.Usage === D3D10_USAGE.STAGING;
    /** What a copy out of a staging resource reads where the program wrote it, for the side that
     * makes it: by then the program may have written there again, or let go of it.
     * @param {any} source @param {number} subresource @param {Box | null} box */
    const noteCopied = (source, subresource, box)=>{
        const backing = backingOf(source);
        if (!recorded || !(backing.lent || (stagedHere(source, backing) && !backing.due)))
        {
            return;
        }
        const geometry = levelOf(source, subresource);
        const { left, top, front, rowBytes, rows, depth } = regionOf(backing.layout, geometry, box);
        const { rowPitch, depthPitch } = geometry;
        const first = front * depthPitch + top * rowPitch + left;
        const end = (front + depth - 1) * depthPitch + (top + rows - 1) * rowPitch + left
            + rowBytes;
        end > first && noteRead(spanIn(backing, startOf(source, subresource) + first, end - first));
    };
    /**
     * Whether a copy is the other side's alone: into a staging resource out of one the GPU may have
     * written. What that holds from then on is the other side's to say (`playedHolds`).
     *
     * @param {any} destination @param {any} source
     */
    const playedCopy = (destination, source)=>{
        if (!side)
        {
            return false;
        }
        const to = backingOf(destination);
        const from = backingOf(source);
        if (destination.desc.Usage !== D3D10_USAGE.STAGING)
        {
            return recorded && (to.unkept || from.unkept || from.inGuest);
        }
        if (!to.guest && mappable(source) && !source.playedHolds && !destination.playedHolds)
        {
            return false;
        }
        destination.playedHolds = true;
        to.due = recorded;
        to.hostNewer &&= !recorded;
        return recorded;
    };

    /**
     * A box of one resource into another, each side counted in its own blocks: as big, they move
     * one for one.
     *
     * @param {any} destination @param {number} subresource @param {{ x: number, y: number,
     *     z: number }} at @param {any} source @param {number} from @param {Box | null} box
     */
    const copyRows = (destination, subresource, at, source, from, box)=>{
        const given = levelOf(source, from);
        const kept = levelOf(destination, subresource);
        const region = regionOf(backingOf(source).layout, given, box);
        const place = blocksInto(PLACE, backingOf(destination).layout, kept, at.x, at.y, at.z,
            kept.width, kept.height, kept.depth);
        const rowBytes = Math.min(region.rowBytes, place.rowBytes);
        const rows = Math.min(region.rows, place.rows);
        const first = region.top * given.rowPitch + region.left;
        const bytes = subresourceBytes(source, from);
        if (backingOf(destination).unkept)
        {
            noteRead(bytes);
            return;
        }
        const into = writtenHere(destination, subresource);
        for (let z = 0; z < Math.min(region.depth, place.depth); z++)
        {
            putRows(into, (place.front + z) * kept.depthPitch + place.top * kept.rowPitch
                + place.left, kept.rowPitch, bytes, (region.front + z) * given.depthPitch + first,
            given.rowPitch, rowBytes, rows);
        }
    };
    /** @param {any} destination @param {number} offset @param {any} source
     * @param {Box | null} box */
    const bufferCopy = (destination, offset, source, box)=>{
        const to = backingOf(destination);
        const from = backingOf(source);
        const left = box ? box.left : 0;
        const size = Math.min((box ? box.right : from.size) - left, to.size - offset,
            from.size - left);
        if (size <= 0)
        {
            return;
        }
        const bytes = from.lent ? spanIn(from, 0, from.size) : from.bytes;
        to.unkept ? noteRead(bytes)
            : putBytes(writtenIn(to, to.bytes), offset, bytes, left, size);
    };
    /** The program's bytes into a box of a resource's here. @param {any} resource
     * @param {number} subresource @param {Box | null} box @param {any} data @param {number} from
     * @param {number} rowPitch @param {number} depthPitch */
    const update = (resource, subresource, box, data, from, rowPitch, depthPitch)=>{
        const backing = backingOf(resource);
        if (isBuffer(resource))
        {
            const left = box ? box.left : 0;
            // An empty box writes nothing.
            const length = !box ? backing.size
                : box.top === 0 && box.front === 0 && box.bottom > 0 && box.back > 0
                    ? Math.max(0, Math.min(box.right, backing.size) - left) : 0;
            length > 0 && putRows(writtenIn(backing, backing.bytes), left, length, data, from,
                rowPitch, length, 1);
            return;
        }
        const geometry = levelOf(resource, subresource);
        const region = regionOf(backing.layout, geometry, box);
        const into = writtenHere(resource, subresource);
        // A pitch is the program's to the byte: of zero, each row or slice is the same bytes.
        for (let z = 0; z < region.depth; z++)
        {
            putRows(into, (region.front + z) * geometry.depthPitch + region.top * geometry.rowPitch
                + region.left, geometry.rowPitch, data, from + z * depthPitch, rowPitch,
            region.rowBytes, region.rows);
        }
    };

    /**
     * An unmap's bytes, for the side that draws and for what is kept here. `promised`: told the
     * ranges the program will not write again before they are read, null for a map that says
     * nothing.
     *
     * @param {any} resource @param {number} subresource
     * @param {((of: object, address: number, length: number, noOverwrite: boolean) => void)
     *     | null} promised @param {boolean} [noOverwrite]  the storage may have more unread
     */
    const unmapped = (resource, subresource, promised, noOverwrite = false)=>{
        const backing = backingOf(resource);
        // Of bytes that are the program's alone the copy that takes them reads them.
        if (!backing.guest || backing.lent)
        {
            return;
        }
        const at = startOf(resource, subresource);
        const length = lengthOf(resource, subresource);
        if (!backing.inGuest)
        {
            hasBytes(resource, 'Unmap') && takeWritten(backing, at, length);
            return;
        }
        backing.due = false;
        // Read alone, so that the side that draws is lent it.
        const count = guestSpans(backing, at, length);
        for (let index = 0; index < count; index += 2)
        {
            const from = backing.guest.base + WRITTEN_SPANS[index];
            const size = WRITTEN_SPANS[index + 1] - WRITTEN_SPANS[index];
            if (promised)
            {
                promised(resource, from, size, noOverwrite);
                continue;
            }
            verifyGuestRange(/** @type {GuestStorage} */ (guest).memory, from, size);
        }
    };
    /** Whether a copy not made yet reads a part of a resource where the program writes it.
     * @param {any} resource @param {any} backing @param {number} address @param {number} length */
    const stillRead = (resource, backing, address, length)=>
        (backing.lent || stagedHere(resource, backing))
            && guest?.reading?.(address, length) === true;
    /** What a map answers, read before the next. */
    const MAPPED = { data: /** @type {Uint8Array | null} */ (null), rowPitch: 0, depthPitch: 0,
        address: /** @type {number | undefined} */ (0), bytes: 0 };
    const nothing = ()=>{};
    const done = Promise.resolve();

    /** @param {any} backing @returns {Promise<void>} */
    // cold: a map that waits.
    const mappedLater = backing=>done.then(()=>void guestMapped(backing, 0));

    return {
        /** Nothing is drawn here. */
        draws: false,
        draw: nothing, drawAuto: nothing, dispatch: nothing, resolve: nothing, dispose: nothing,
        clearRenderTargetView: nothing, clearDepthStencilView: nothing, streamTargets: nothing,
        streamStatistics: ()=>null, beginOcclusion: ()=>null, endOcclusion: nothing,
        gpuArguments: ()=>false,
        recorded: ()=>0, submitted: ()=>0, idle: ()=>done, flush: ()=>done,
        present(){
            frames++;
            return done;
        },

        /** What a resource another device may open keeps, for that device's object to take as its
         * own (`internal/sharing.js`). @param {any} resource */
        shareBacking: resource=>backingOf(resource),
        /** @param {any} resource @param {any} backing */
        adoptBacking(resource, backing){
            backings.set(resource, backing);
            this.retain(resource, resource);
        },
        /** `holder` keeps a resource's bytes until it lets go. @param {any} resource
         * @param {object} holder */
        retain(resource, holder){
            const backing = backings.get(resource);
            if (backing && !holders.has(holder))
            {
                holders.add(holder);
                backing.holders++;
            }
        },
        /** @param {any} resource @param {object} holder */
        letGo(resource, holder){
            const backing = backings.get(resource);
            holders.delete(holder) && --backing.holders === 0 && backing.forget();
        },
        /** The program's last reference is gone, and the memory it mapped goes back. A view still
         * holding the resource may hand it out again. @param {any} resource */
        resourceReleased(resource){
            const backing = backings.get(resource);
            if (backing?.guest)
            {
                for (const base of backing.guest.blocks)
                {
                    guest?.free?.(base);
                }
                backing.guest = null;
                backing.lent = false;
                backing.guestReleased = true;
                // Where it lay went; the device that draws has what it held.
                resource.playedHolds ||= side !== undefined
                    && resource.desc.Usage === D3D10_USAGE.STAGING;
            }
        },
        /** Where a resource lies that is mapped in guest memory. @param {any} resource
         * @returns {{ base: number, length: number } | null} */
        guestOf: resource=>backings.get(resource)?.guest ?? null,

        /** @param {any} resource @param {SubresourceData[] | null} initialData */
        resourceCreated(resource, initialData){
            const backing = backingOf(resource, initialData !== null);
            resource.refCount > 0 && this.retain(resource, resource);
            // What a program maps has its bytes from the start, or is not made.
            mappable(resource) && !backing.inGuest && void backing.bytes;
            const all = (resource.desc.MipLevels ?? 1) * backing.layout.slices;
            // cold: as a resource is made.
            (initialData ?? []).slice(0, all).forEach((source, index)=>{
                // Of bytes the program's device put where they are.
                if (!source?.pSysMem || (backing.lent && side === 'played'))
                {
                    return;
                }
                const geometry = levelOf(resource, index);
                const pitch = source.SysMemPitch || geometry.rowPitch;
                const slicePitch = source.SysMemSlicePitch || pitch * geometry.rows;
                if (backing.inGuest)
                {
                    guestGiven(backing, startOf(resource, index), geometry, source.pSysMem, pitch,
                        slicePitch);
                }
                else if (backing.unkept)
                {
                    noteRead(source.pSysMem);
                }
                else
                {
                    update(resource, index, null, source.pSysMem, 0, pitch, slicePitch);
                }
            });
        },

        /**
         * @param {any} resource @param {number} subresource
         * @param {number} [mapType]
         * @returns {{ data: Uint8Array | null, rowPitch: number, depthPitch: number,
         *     address?: number, bytes?: number } | null}  none where there is no room for its bytes
         */
        map(resource, subresource, mapType = 0){
            const backing = backingOf(resource);
            const level = levelOf(resource, subresource);
            MAPPED.rowPitch = level.rowPitch;
            MAPPED.depthPitch = level.depthPitch;
            MAPPED.bytes = level.depthPitch * level.depth;
            MAPPED.data = null;
            MAPPED.address = undefined;
            if (backing.inGuest)
            {
                backing.guest ??= guestStorageOf(resource.desc, backing.size);
                if (!backing.guest)
                {
                    return null;
                }
                const address = backing.guest.base + startOf(resource, subresource);
                MAPPED.address = address;
                // As on Windows, a map waits until a copy out of it was made.
                stillRead(resource, backing, address, MAPPED.bytes) && guest?.playedFirst?.();
                // A DISCARD with no other storage to go on: what was lent of this one with no page
                // held is read first.
                mapType === D3D10_MAP.WRITE_DISCARD && guest?.reading?.(address, MAPPED.bytes)
                    && guest.playedFirst?.();
                return MAPPED;
            }
            if (!hasBytes(resource, 'Map'))
            {
                return null;
            }
            if (backing.guestReleased && !backing.guest)
            {
                backing.guest = guestStorageOf(resource.desc, backing.size);
                backing.hostNewer = backing.guest !== null;
            }
            if (backing.guest)
            {
                MAPPED.address = guestMapped(backing, startOf(resource, subresource));
            }
            else
            {
                MAPPED.data = /** @type {Uint8Array} */ (subresourceBytes(resource, subresource));
            }
            return MAPPED;
        },
        /** @param {any} resource @param {number} subresource */
        unmap(resource, subresource){
            unmapped(resource, subresource, null);
        },
        /** More storages for a mapped buffer, in one block, which the guest's map may move it onto
         * for a DISCARD (`seam/d3d10-inguest.js`): the first's address, 0 for none.
         * @param {any} resource @param {number} count @param {number} stride */
        addStorages(resource, count, stride){
            const { guest: place } = backingOf(resource);
            // With no watch all of a storage would be sent that holds only what was written since.
            const first = place?.tracked
                ? /** @type {GuestStorage} */ (guest).allocate(count * stride) : 0;
            first && place.blocks.push(first);
            for (let at = 0; at < (first ? count : 0); at++)
            {
                const base = first + at * stride;
                place.storages.set(base, watchedAt(base, place.length));
            }
            return first;
        },
        /** Whether the side that draws reads in a storage yet. @param {any} resource
         * @param {number} base */
        storageUnread: (resource, base)=>guest?.reading?.(base, backingOf(resource).size) === true,
        /** An unmap the guest made of a buffer on one of its storages, which it is on from here on.
         * @param {any} resource @param {number} base
         * @param {boolean} discard @param {boolean} noOverwrite */
        unmapStorage(resource, base, discard, noOverwrite){
            const { guest: place } = backingOf(resource);
            const storage = place?.storages.get(base);
            if (storage)
            {
                place.base = base;
                place.tracked = storage.tracked;
                unmapped(resource, 0, guest?.promised ?? null, noOverwrite);
            }
        },

        /** @param {any} resource @param {number} subresource @param {Box | null} box
         * @param {import('../internal/guest-span.js').ByteData} data @param {number} rowPitch
         * @param {number} depthPitch */
        updateSubresource(resource, subresource, box, data, rowPitch, depthPitch){
            const backing = backingOf(resource);
            // A ring's bytes go on from where they lie in it.
            const inRing = data instanceof ByteWindow;
            const lies = inRing ? data.source : data;
            const from = inRing ? data.from : 0;
            if (backing.guest && backing.inGuest)
            {
                // The whole of a mapped buffer as a deferred context's map left it.
                try
                {
                    guestGiven(backing, 0, backing.layout.levels[0], spanOf(data), rowPitch,
                        rowPitch);
                }
                catch (e){
                    lostFor('a write mapped on a deferred context', e);
                }
            }
            else if (backing.unkept)
            {
                noteRead(isBuffer(resource) ? lies : spanOf(data));
            }
            else if (hasBytes(resource, 'UpdateSubresource'))
            {
                update(resource, subresource, box, lies, from, rowPitch, depthPitch);
            }
        },
        /** @param {any} destination @param {number} subresource @param {{ x: number, y: number,
         *     z: number }} at @param {any} source @param {number} from @param {Box | null} box */
        copySubresourceRegion(destination, subresource, at, source, from, box){
            keepHere(backingOf(destination));
            noteCopied(source, from, box);
            if (playedCopy(destination, source))
            {
                return;
            }
            try
            {
                isBuffer(source) ? bufferCopy(destination, at.x, source, box)
                    : copyRows(destination, subresource, at, source, from, box);
            }
            catch (e){
                lostFor('a copy', e);
            }
        },
        /** @param {any} destination @param {any} source */
        copyResource(destination, source){
            const count = (source.desc.MipLevels ?? 1) * backingOf(source).layout.slices;
            for (let index = 0; index < count; index++)
            {
                this.copySubresourceRegion(destination, index, { x: 0, y: 0, z: 0 }, source, index,
                    null);
            }
        },
        /** An append view's count goes into it, which only a GPU has. @param {any} destination */
        copyStructureCount: destination=>keepHere(backingOf(destination)),

        /**
         * A box filter down the levels of a view, of texels of four bytes of eight bits each.
         *
         * @param {any} resource
         * @param {{ mip: number, levels: number, first: number, count: number } | null} range
         */
        generateMips(resource, range){
            const { layout, unkept } = backingOf(resource);
            if (unkept)
            {
                return;
            }
            if (layout.texelBytes !== 4 || layout.storage?.conversion
                || !/^(rgba8|bgra8)/.test(layout.format ?? ''))
            {
                diverge(`GenerateMips on a ${layout.format} texture is not generated: only`
                    + ' eight-bit four-channel formats are filtered');
                return;
            }
            if (!hasBytes(resource, 'GenerateMips'))
            {
                return;
            }
            const { mip, levels, first, count } = range ?? { mip: 0, levels: layout.levels.length,
                first: 0, count: layout.slices };
            for (let slice = first; slice < first + count; slice++)
            {
                for (let level = mip + 1; level < mip + levels; level++)
                {
                    const at = slice * resource.desc.MipLevels + level;
                    halve(levelOf(resource, at - 1), subresourceBytes(resource, at - 1),
                        levelOf(resource, at), writtenHere(resource, at));
                }
            }
        },
        /** A texture's texels set to what a clear of a view through which it is written makes.
         * @param {any} view @param {number[]} values @param {boolean} float */
        clearUnorderedAccessView(view, values, float){
            const { resource, range } = view;
            const backing = backingOf(resource);
            if (view.dimensionName === 'BUFFER' || backing.unkept
                || !hasBytes(resource, 'a clear of an unordered access view'))
            {
                return;
            }
            const made = /** @type {{ desc?: any }} */ ({});
            view.GetDesc(made);
            const { Format } = made.desc;
            const element = clearElement(Format, values, float);
            if (!element || element.length !== backing.layout.texelBytes)
            {
                diverge(`a ${float ? 'Float' : 'Uint'} clear of a texture view in format ${Format}`
                    + ' writes nothing');
                return;
            }
            const geometry = backing.layout.levels[range.mip];
            for (let slice = range.first; slice < range.first + range.count; slice++)
            {
                const base = geometry.offset + slice * (resource.dimension === TEXTURE3D
                    ? geometry.depthPitch : backing.layout.sliceBytes);
                for (let at = base; at < base + geometry.rowPitch * geometry.height;
                    at += element.length)
                {
                    backing.bytes.set(element, at);
                }
            }
        },

        /** The bytes an indirect call's counts are read from; null where they are not here.
         * @param {any} resource @returns {Uint8Array | null} */
        bufferBytes(resource){
            const backing = backingOf(resource);
            if (backing.unkept || backing.inGuest)
            {
                return null;
            }
            backing.guest && takeWritten(backing, 0, backing.size);
            return hasBytes(resource, 'an indirect call') ? backing.bytes : null;
        },
        /** Whether a map would wait for a copy out of the subresource that is not made yet.
         * @param {any} resource @param {number} subresource */
        stillRead(resource, subresource){
            const backing = backings.get(resource);
            return !!backing?.guest && stillRead(resource, backing,
                backing.guest.base + startOf(resource, subresource),
                lengthOf(resource, subresource));
        },
        /** What a map has to wait for: bytes that came before it, written where the program reads
         * them after this call, as a played device's writes during one go nowhere.
         * @param {any} resource @param {number} [mapType]  the map that asks
         * @returns {Promise<void> | null} */
        pendingReadback(resource, mapType){
            const backing = backings.get(resource);
            return side === 'played' && backing?.hostNewer && backing.guest
                && (mapType === D3D10_MAP.READ || mapType === D3D10_MAP.READ_WRITE
                    || resource.playedHolds)
                ? mappedLater(backing) : null;
        },
        diagnostics: ()=>({ frames, held: heldBy.line() }),
    };
}

/**
 * A level as the one above it, each texel the mean of the two by two it covers, or of a volume the
 * two by two by two.
 *
 * @param {LevelGeometry} upper @param {any} from @param {LevelGeometry} lower @param {any} into
 */
function halve(upper, from, lower, into){
    // The two by two of a texel, and the same of the next slice in a volume.
    const corners = upper.depth > 1 ? 8 : 4;
    for (let at = 0; at < lower.width * lower.height * lower.depth * 4; at++)
    {
        const texel = at >> 2;
        const x = texel % lower.width;
        const y = Math.floor(texel / lower.width) % lower.height;
        const z = Math.floor(texel / (lower.width * lower.height));
        let sum = 0;
        for (let corner = 0; corner < corners; corner++)
        {
            sum += from[Math.min(upper.depth - 1, z * 2 + (corner >> 2)) * upper.depthPitch
                + Math.min(upper.height - 1, y * 2 + (corner >> 1 & 1)) * upper.rowPitch
                + Math.min(upper.width - 1, x * 2 + (corner & 1)) * 4 + (at & 3)];
        }
        into[z * lower.depthPitch + y * lower.rowPitch + x * 4 + (at & 3)]
            = Math.floor((sum + corners / 2) / corners);
    }
}
