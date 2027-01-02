/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Resources and the views onto them.
 *
 * The separation is the point of the API. A resource is created once from an
 * immutable description and never changes shape; what a draw actually binds is
 * a *view*, which names a format, a dimensionality and a slice of the resource.
 * Two consequences the older APIs have no equivalent of:
 *
 * - **A view does not own the resource it looks at.** Creating one takes a
 *   reference on the *device* and none at all on the resource, so a program can
 *   release the texture and keep the view; the storage stays alive because the
 *   view holds it internally, not because the count says so. A layer that
 *   AddRefs the resource here reports every resource's count one too high, and
 *   every leak check built on those counts then passes when it should not.
 * - **A view over a typeless resource is where the type is decided**, and a
 *   view that names no format cannot decide one. That is why a null view
 *   description -- which means "the obvious view of the whole thing" -- is a
 *   failure on a typeless resource, and always a failure on a buffer, which has
 *   no obvious view at all.
 *
 * `MipLevels` of zero at creation means the full chain, and the description
 * reads back with the resolved number rather than the zero that was asked for.
 */

import { SmallMap } from '../../../system/small.js';
import { ComObject, attachCom } from './com.js';
import {
    ALL_REMAINING, D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP,
    D3D10_MAP_FLAG_DO_NOT_WAIT, D3D10_RESOURCE_DIMENSION, D3D10_RESOURCE_MISC,
    D3D10_USAGE, D3D11_BIND_UNORDERED_ACCESS, D3D11_BUFFER_UAV_FLAG, D3D11_RESOURCE_MISC,
    DXGI_ERROR_INVALID_CALL, DXGI_ERROR_WAS_STILL_DRAWING, DXGI_FORMAT, DXGI_USAGE,
    E_INVALIDARG, E_OUTOFMEMORY, FORMAT_INFO, FORMAT_KIND, IID, S_OK,
} from './constants.js';
import { acquireSync, releaseSync } from './sharing.js';
import { VIEW_UNION } from './structs.js';
import { fullMipChainLength, levelExtent, resolveViewFormat } from './validity.js';

/**
 * Which view dimension names suit which resource shape.
 *
 * @type {Readonly<Record<number, { single: string, array: string }>>}
 */
const VIEW_SHAPE = Object.freeze({
    [D3D10_RESOURCE_DIMENSION.TEXTURE1D]: Object.freeze({
        single: 'TEXTURE1D', array: 'TEXTURE1DARRAY',
    }),
    [D3D10_RESOURCE_DIMENSION.TEXTURE2D]: Object.freeze({
        single: 'TEXTURE2D', array: 'TEXTURE2DARRAY',
    }),
    [D3D10_RESOURCE_DIMENSION.TEXTURE3D]: Object.freeze({
        single: 'TEXTURE3D', array: 'TEXTURE3D',
    }),
});

/**
 * @typedef {Object} MappedSubresource
 * @property {Uint8Array | null} data  null where they are in guest memory alone
 * @property {number} rowPitch
 * @property {number} depthPitch
 * @property {number} [address]  where the bytes are in guest memory, when they are there
 * @property {number} [bytes]  and how many
 */

/**
 * @typedef {Object} ResourceStorage
 *     Where a resource's bytes live between the program and the GPU.
 * @property {(resource: any, subresource: number, mapType: number) => MappedSubresource
 *     | null} map
 *           None where there is no room for its bytes.
 * @property {boolean} [answered]  the program was answered already (`DeviceOptions`)
 * @property {(resource: any, subresource: number, discard: boolean,
 *             noOverwrite: boolean) => void} unmap
 * @property {(resource: any, mapType?: number) => Promise<void> | null} [pending]
 *     The GPU work a map of this resource has to wait for, if any.
 * @property {(resource: any, subresource: number) => boolean} [stillRead]  whether a map would
 *     wait for a copy out of it
 * @property {(resource: any) => Promise<void> | null} [readBack]
 *     The GPU's copy of the first subresource brought into the host bytes,
 *     settled when it has arrived; null when the host bytes are current.
 * @property {(resource: any) => { base: number, length: number } | null} [guest]
 *     Where a resource the program maps keeps its bytes in guest memory, if it does.
 * @property {(resource: any, holder: object) => void} retain  an object over the resource
 *     is there: what the GPU keeps of it stays until it lets go
 * @property {(resource: any, holder: object) => void} letGo
 * @property {(resource: any, base: number) => boolean} [storageUnread]  whether what was written
 *     in a storage of a buffer is still to be read
 * @property {(resource: any, count: number, stride: number) => number} [addStorages]
 * @property {(resource: any, base: number, discard: boolean, noOverwrite: boolean) => void}
 *     [unmapStorage]
 */

/**
 * The formats GDI draws into as they are: four bytes a pixel, blue first,
 * the fourth byte unused -- a 32-bit DIB.
 *
 * @type {ReadonlySet<number>}
 */
const DC_FORMATS = new Set([
    DXGI_FORMAT.B8G8R8A8_UNORM, DXGI_FORMAT.B8G8R8A8_UNORM_SRGB, DXGI_FORMAT.B8G8R8A8_TYPELESS,
    DXGI_FORMAT.B8G8R8X8_UNORM, DXGI_FORMAT.B8G8R8X8_UNORM_SRGB, DXGI_FORMAT.B8G8R8X8_TYPELESS,
]);

/**
 * @typedef {Object} ResourceOptions
 * @property {number} dimension          A D3D10_RESOURCE_DIMENSION.
 * @property {any} desc                  Already validated and resolved.
 * @property {readonly string[]} interfaces
 * @property {() => void} retainDevice
 * @property {() => void} releaseDevice
 * @property {() => any} device
 * @property {ResourceStorage} storage
 * @property {boolean} [implicit]        A swap chain's back buffer is not the caller's.
 * @property {() => void} [onFirstRef]
 * @property {() => void} [onLastRef]
 */

/**
 * Whether a map of this kind is allowed on a resource with this usage and
 * CPU access, as the runtime decides it: reading needs read access, a plain
 * write needs write access on something that is not dynamic, discarding is
 * for dynamic resources only, and no-overwrite is a promise only a dynamic
 * *buffer* can make -- a dynamic texture refuses it.
 *
 * @param {any} desc
 * @param {number} mapType
 * @param {boolean} isBuffer
 * @returns {boolean}
 */
function mapAllowed(desc, mapType, isBuffer){
    const read = (desc.CPUAccessFlags & D3D10_CPU_ACCESS.READ) !== 0;
    const write = (desc.CPUAccessFlags & D3D10_CPU_ACCESS.WRITE) !== 0;
    const dynamic = desc.Usage === D3D10_USAGE.DYNAMIC;
    switch (mapType)
    {
        case D3D10_MAP.READ:
            return read;
        case D3D10_MAP.WRITE:
            return write && !dynamic;
        case D3D10_MAP.READ_WRITE:
            return read && write;
        case D3D10_MAP.WRITE_DISCARD:
            return dynamic;
        case D3D10_MAP.WRITE_NO_OVERWRITE:
            return dynamic && isBuffer;
        default:
            return false;
    }
}

/**
 * A buffer or a texture of Direct3D 10 and 11. A class, as `ComObject` says: a program holds
 * them by the thousand.
 */
class Resource extends ComObject {
    #options;
    #isBuffer;
    #subresources;
    /** Subresource -> the map type it is held under. @type {SmallMap<number, number>} */
    #mapped = new SmallMap();
    #evictionPriority = 0;
    #dcHeld = false;

    /** @param {ResourceOptions} options */
    constructor(options){
        super();
        this.#options = options;
        this.#isBuffer = options.dimension === D3D10_RESOURCE_DIMENSION.BUFFER;
        this.#subresources = this.#isBuffer ? 1
            : options.desc.MipLevels * (options.desc.ArraySize ?? 1);
        this.dimension = options.dimension;
        this.desc = options.desc;
    }

    /**
     * Where the bytes a map hands out are in guest memory, and how many,
     * when they are there: what a recording sends of them (`remote/replay.js`).
     */
    get base(){
        return this.#options.storage.guest?.(this)?.base;
    }

    get length(){
        return this.#options.storage.guest?.(this)?.length;
    }

    /**
     * @param {Promise<void>} pending @param {number} subresource @param {number} mapType
     * @param {number} flags @param {any} out
     */
    #mappedAfter(pending, subresource, mapType, flags, out){
        return pending.then(()=>this.Map(subresource, mapType, flags, out));
    }

    /**
     * @param {number} subresource
     * @param {number} mapType
     * @param {number} flags
     * A subresource whose bytes live in guest memory hands out its address
     * (`pData`) and how many bytes it has; one whose bytes are the host's
     * hands those out (`data`).
     *
     * @param {{ data?: Uint8Array | null, rowPitch?: number, depthPitch?: number,
     *     pData?: number, bytes?: number }} out
     * @returns {number}
     */
    Map(subresource, mapType, flags, out){
        out.data = null;
        if (subresource >= this.#subresources
            || !mapAllowed(this.desc, mapType, this.#isBuffer))
        {
            return E_INVALIDARG;
        }
        const pending = this.pendingReadback(mapType);
        if ((flags & D3D10_MAP_FLAG_DO_NOT_WAIT) !== 0
            && (pending || this.#options.storage.stillRead?.(this, subresource)))
        {
            return DXGI_ERROR_WAS_STILL_DRAWING;
        }
        if (pending)
        {
            // What the GPU is copying into it comes first. The seam waits
            // before it maps; a device played elsewhere is mapped as asked.
            return /** @type {any} */ (this.#mappedAfter(pending, subresource, mapType, flags,
                out));
        }
        const { storage } = this.#options;
        const held = storage.map(this, subresource, mapType);
        if (!held)
        {
            // The program writes there all the same where it was told it may: its unmap comes,
            // and takes what was written once there is room.
            if (storage.answered)
            {
                this.#mapped.set(subresource, mapType);
            }
            return E_OUTOFMEMORY;
        }
        this.#mapped.set(subresource, mapType);
        out.data = held.data;
        out.rowPitch = held.rowPitch;
        out.depthPitch = held.depthPitch;
        if (held.address !== undefined)
        {
            out.pData = held.address;
            out.bytes = held.bytes;
        }
        return S_OK;
    }

    /**
     * What a map has to wait for: a copy the GPU is still making into
     * this resource. A caller that can wait, waits for it before `Map`.
     *
     * @param {number} [mapType]
     * @returns {Promise<void> | null}
     */
    pendingReadback(mapType){
        return this.#options.storage.pending?.(this, mapType) ?? null;
    }

    /**
     * More storages in guest memory for a buffer whose bytes live there,
     * which the guest's map moves the buffer onto for a DISCARD while the
     * device's command ring still holds the unmap of the one before
     * (`seam/d3d10-inguest.js`). Not Direct3D's: the seam's.
     *
     * @param {number} count @param {number} stride  the bytes from one to the next
     * @returns {number} the first's address, or 0 for none
     */
    AddStorages(count, stride){
        return this.#isBuffer ? this.#options.storage.addStorages?.(this, count, stride) ?? 0 : 0;
    }

    /**
     * Whether the side that draws has yet to read what an unmap left in a storage: no DISCARD is
     * to have it before. Not Direct3D's: the seam's.
     *
     * @param {number} base @returns {boolean}
     */
    GetStorageUnread(base){
        return this.#options.storage.storageUnread?.(this, base) === true;
    }

    /**
     * An unmap the guest made, from the device's command ring: the buffer
     * is on that storage from here on. Not Direct3D's: the seam's.
     *
     * @param {number} base  the storage
     * @param {number} mapType  what the guest mapped it as
     */
    UnmapStorage(base, mapType){
        this.#options.storage.unmapStorage?.(this, base, mapType === D3D10_MAP.WRITE_DISCARD,
            mapType === D3D10_MAP.WRITE_NO_OVERWRITE);
    }

    /** @param {number} subresource */
    Unmap(subresource){
        const mapType = this.#mapped.get(subresource);
        if (mapType === undefined)
        {
            return;
        }
        this.#mapped.delete(subresource);
        if (mapType !== D3D10_MAP.READ)
        {
            this.#options.storage.unmap(this, subresource,
                mapType === D3D10_MAP.WRITE_DISCARD,
                mapType === D3D10_MAP.WRITE_NO_OVERWRITE);
        }
    }

    /**
     * The surface's pixels opened to GDI (IDXGISurface1::GetDC): only a
     * texture made GDI-compatible, of one subresource and one sample, in
     * a format GDI draws as it is, and only once at a time and never
     * while it is mapped (d3d10_1.c:712-744). Unless the program
     * discards them, the pixels are what the GPU last drew, which
     * `ready` waits for.
     *
     * @param {boolean} discard
     * @returns {{ hr: number, data?: Uint8Array, rowPitch?: number,
     *             ready?: Promise<void> | null }}
     */
    OpenDC(discard){
        const gdi = ((this.desc.MiscFlags ?? 0) & D3D10_RESOURCE_MISC.GDI_COMPATIBLE) !== 0;
        if (!gdi || this.#dcHeld || this.#mapped.size > 0 || this.#subresources !== 1
            || !DC_FORMATS.has(this.#options.desc.Format)
            || (this.#options.desc.SampleDesc?.Count ?? 1) !== 1)
        {
            return { hr: DXGI_ERROR_INVALID_CALL };
        }
        this.#dcHeld = true;
        const ready = discard ? null : this.#options.storage.readBack?.(this) ?? null;
        const held = this.#options.storage.map(this, 0, D3D10_MAP.READ_WRITE);
        if (!held)
        {
            this.#dcHeld = false;
            return { hr: E_OUTOFMEMORY };
        }
        return { hr: S_OK, data: held.data ?? undefined, rowPitch: held.rowPitch, ready };
    }

    /**
     * GDI done with the pixels: what it drew goes to the GPU.
     *
     * @returns {number}
     */
    CloseDC(){
        if (!this.#dcHeld)
        {
            return DXGI_ERROR_INVALID_CALL;
        }
        this.#dcHeld = false;
        this.#options.storage.unmap(this, 0, false, false);
        return S_OK;
    }

    /** @param {{ desc?: any }} out */
    GetDesc(out){
        if (!out)
        {
            return E_INVALIDARG;
        }
        out.desc = this.#options.desc;
        return S_OK;
    }

    /** @param {{ type?: number }} out */
    GetType(out){
        out.type = this.#options.dimension;
        return S_OK;
    }

    /** @param {{ device?: any }} out */
    GetDevice(out){
        this.#options.retainDevice();
        out.device = this.#options.device();
        return S_OK;
    }

    /**
     * The share this object is one of, when it was made or opened shared
     * (`sharing.js`).
     *
     * @type {import('../internal/sharing.js').Share | null}
     */
    share = null;

    /**
     * IDXGIResource::GetSharedHandle: a legacy handle for a resource made
     * shared, none for one that is not, and a refusal for one that only
     * an NT handle names (test_shared_resource).
     *
     * @param {{ handle?: number }} out
     * @returns {number}
     */
    GetSharedHandle(out){
        const share = this.share;
        if (share?.nt)
        {
            return E_INVALIDARG;
        }
        out.handle = share ? share.key : 0;
        return S_OK;
    }

    /**
     * What an NT handle made by IDXGIResource1::CreateSharedHandle names:
     * the share's key, for a resource made with SHARED_NTHANDLE only.
     *
     * @returns {number | null}
     */
    ntShareKey(){
        return this.share?.nt ? this.share.key : null;
    }

    /**
     * @param {number} key @param {number} milliseconds
     * @returns {number | Promise<number>}
     */
    AcquireSync(key, milliseconds){
        return this.share?.mutex
            ? acquireSync(this.share, this.#options.device(), key, milliseconds)
            : DXGI_ERROR_INVALID_CALL;
    }

    /** @param {number} key @returns {number} */
    ReleaseSync(key){
        return this.share?.mutex ? releaseSync(this.share, this.#options.device(), key)
            : DXGI_ERROR_INVALID_CALL;
    }

    /**
     * Kept and read back: nothing here is ever evicted, so the priority
     * orders nothing, but a program reads back what it set.
     *
     * @param {number} priority
     */
    SetEvictionPriority(priority){
        this.#evictionPriority = priority >>> 0;
    }

    /** @returns {number} */
    GetEvictionPriority(){
        return this.#evictionPriority;
    }

    /**
     * What DXGI says the resource is for: a back buffer's usage word as
     * its swap chain gave it, and for anything else the two halves of the
     * bind flags DXGI has names for.
     *
     * @returns {number}
     */
    GetUsage(){
        if (this.#options.desc.DXGIUsage !== undefined)
        {
            return this.#options.desc.DXGIUsage;
        }
        const bind = this.#options.desc.BindFlags ?? 0;
        return ((bind & D3D10_BIND.SHADER_RESOURCE) !== 0 ? DXGI_USAGE.SHADER_INPUT : 0)
            | ((bind & D3D10_BIND.RENDER_TARGET) !== 0 ? DXGI_USAGE.RENDER_TARGET_OUTPUT : 0)
            | ((bind & D3D11_BIND_UNORDERED_ACCESS) !== 0 ? DXGI_USAGE.UNORDERED_ACCESS : 0);
    }
}

/**
 * @param {ResourceOptions} options
 */
export function createResource(options){
    return attachCom(new Resource(options), {
        interfaces: options.interfaces,
        // Asked through DXGI, a resource's parent is the device it belongs to.
        parent: options.device(),
        implicit: options.implicit,
        onFirstRef: self=>{
            options.retainDevice();
            options.storage.retain(self, self);
            options.onFirstRef?.();
        },
        onLastRef: ()=>{
            options.onLastRef?.();
            options.releaseDevice();
        },
        onGone: self=>options.storage.letGo(self, self),
    });
}

/**
 * How many slices a view of this resource can reach at a given mip slice.
 *
 * A 3D texture is the awkward one: its "slices" are the depth of the *mip
 * level being viewed*, which halves with every level, where an array's slice
 * count is the same at every level.
 *
 * @param {any} resource
 * @param {number} mipSlice
 * @returns {number}
 */
function availableSlices(resource, mipSlice){
    if (resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D)
    {
        return levelExtent(resource.desc.Depth, mipSlice);
    }
    return resource.desc.ArraySize;
}

/**
 * @param {any} resource
 * @param {Record<string, number>} dimensions  The view kind's dimension enumeration.
 * @returns {string | null} the name of the dimension a default view would use
 */
function defaultDimensionName(resource, dimensions){
    const shape = VIEW_SHAPE[resource.dimension];
    if (!shape)
    {
        return null;
    }
    if (resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D)
    {
        return dimensions[shape.single] === undefined ? null : shape.single;
    }
    // A cube's obvious view is a cube where the kind has one -- a shader reads
    // it as one -- and its six faces as an array where it has not.
    if (isCube(resource) && dimensions.TEXTURECUBE !== undefined)
    {
        // Two cubes' faces or more are viewed as an array of them, where the
        // kind has one.
        return resource.desc.ArraySize >= 12 && dimensions.TEXTURECUBEARRAY !== undefined
            ? 'TEXTURECUBEARRAY' : 'TEXTURECUBE';
    }
    const name = isMultisampled(resource)
        ? (resource.desc.ArraySize > 1 ? 'TEXTURE2DMSARRAY' : 'TEXTURE2DMS')
        : resource.desc.ArraySize > 1 ? shape.array : shape.single;
    return dimensions[name] === undefined ? null : name;
}

/** @param {any} resource */
function isMultisampled(resource){
    return (resource.desc.SampleDesc?.Count ?? 1) > 1;
}

/** @param {any} resource */
function isCube(resource){
    return resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE2D
        && ((resource.desc.MiscFlags ?? 0) & D3D10_RESOURCE_MISC.TEXTURECUBE) !== 0;
}

/**
 * @param {number} dimension  A view dimension value.
 * @param {Record<string, number>} dimensions
 * @returns {string | null}
 */
function nameOfDimension(dimension, dimensions){
    const entry = Object.entries(dimensions).find(([, value])=>value === dimension);
    return entry ? entry[0] : null;
}

/**
 * Whether a view dimension can look at this resource at all. The comparison is
 * on the name rather than the number because the three view enumerations
 * number the same shapes differently -- a depth-stencil view's `TEXTURE2D` is
 * 3 where a render-target view's is 4 -- and a layer that compares numbers
 * across them accepts views it should refuse.
 *
 * @param {any} resource
 * @param {string} name
 * @returns {boolean}
 */
function dimensionSuitsResource(resource, name){
    const shape = VIEW_SHAPE[resource.dimension];
    if (!shape)
    {
        return false;
    }
    if (resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D)
    {
        return name === 'TEXTURE3D';
    }
    // A cube view needs a texture made as a cube; a cube can also be viewed
    // as the six slices of a two-dimensional array it is.
    if (name.startsWith('TEXTURECUBE'))
    {
        return isCube(resource);
    }
    // A texture of several samples is viewed only by sample; one of a single
    // sample may still be viewed through a multisampled dimension.
    if (isMultisampled(resource) && !name.startsWith('TEXTURE2DMS'))
    {
        return false;
    }
    // Every name for a shape starts with that shape: TEXTURE2D, TEXTURE2DARRAY,
    // TEXTURE2DMS and TEXTURE2DMSARRAY all view a 2D texture, while TEXTURE1D
    // and TEXTURE3D never do.
    return name.startsWith(shape.single);
}

/**
 * @typedef {Object} ViewRequest
 * @property {any} resource
 * @property {any} desc                 Null asks for the default view.
 * @property {Record<string, number>} dimensions
 * @property {Readonly<Record<string, readonly string[]>>} members
 *     The union members each dimension has; a field of the description that is
 *     not one of its dimension's members is not looked at.
 * @property {number} bindFlag          The bind flag the resource must carry.
 */

/**
 * @typedef {Object} ViewRange  What a view reaches, whatever its dimension calls it.
 * @property {number} mip      The first mip level.
 * @property {number} levels   How many levels.
 * @property {number} first    The first array slice, or depth slice of a volume.
 * @property {number} count    How many.
 */

/**
 * A range of `available` things, asked as a first one and a count where all
 * ones means "to the end".
 *
 * @param {number} first
 * @param {number} requested
 * @param {number} available
 * @returns {number | null} the count, or null if the range does not fit
 */
function sliceCountOf(first, requested, available){
    const count = requested === ALL_REMAINING ? available - first : requested;
    if (first >= available || count < 1 || first + count > available)
    {
        return null;
    }
    return count;
}

/**
 * The whole of view validation, in one place because all three view kinds run
 * exactly these checks and differ only in their dimension enumeration and in
 * which members each dimension's union has: a dimension without an array range
 * views one slice, one without a mip count views one level, and a multisampled
 * one views level zero.
 *
 * @param {ViewRequest} request
 * @returns {{ desc: any, dimensionName: string, range: ViewRange | null } | null}
 *     the description as the view reports it and what it reaches, or null if
 *     the view is refused
 */
export function resolveViewDesc(request){
    const { resource, desc, dimensions } = request;
    if ((resource.desc.BindFlags & request.bindFlag) === 0)
    {
        return null;
    }
    if (resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER)
    {
        // A buffer has no shape to infer a view from, so a null description is
        // not "the obvious one" but a request that cannot be answered -- but
        // for a buffer of structures, whose shape is its stride.
        const structured = ((resource.desc.MiscFlags11 ?? 0)
            & D3D11_RESOURCE_MISC.BUFFER_STRUCTURED) !== 0;
        const asked = desc ?? (structured ? { Format: DXGI_FORMAT.UNKNOWN,
            ViewDimension: dimensions.BUFFER, FirstElement: 0,
            NumElements: Math.floor(resource.desc.ByteWidth / resource.desc.StructureByteStride) }
            : null);
        const reported = asked ? resolveBufferViewDesc(resource, asked, dimensions) : null;
        return reported ? { desc: reported, dimensionName: 'BUFFER', range: null } : null;
    }

    const name = desc
        ? nameOfDimension(desc.ViewDimension, dimensions)
        : defaultDimensionName(resource, dimensions);
    const members = name ? request.members[name] : undefined;
    if (!name || !members || name === 'UNKNOWN' || !dimensionSuitsResource(resource, name))
    {
        return null;
    }

    const format = resolveViewFormat(resource.desc.Format, desc ? desc.Format : 0,
        resource.desc.DXGIUsage !== undefined);
    if (format === null)
    {
        return null;
    }

    /** @param {string} member @param {number} fallback */
    const asked = (member, fallback)=>(desc ? desc[member] ?? fallback : fallback);
    /** @type {Record<string, number>} */
    const values = {};

    if (members.includes('Flags'))
    {
        values.Flags = asked('Flags', 0);
    }
    const mipMember = members.includes('MostDetailedMip') ? 'MostDetailedMip' : 'MipSlice';
    const mip = members.includes(mipMember) ? asked(mipMember, 0) : 0;
    if (mip >= resource.desc.MipLevels)
    {
        return null;
    }
    values[mipMember] = mip;
    let levels = 1;
    if (members.includes('MipLevels'))
    {
        const count = sliceCountOf(mip, asked('MipLevels', ALL_REMAINING),
            resource.desc.MipLevels);
        if (count === null)
        {
            return null;
        }
        levels = count;
        values.MipLevels = levels;
    }

    let first = 0;
    let count = 1;
    for (const [firstMember, countMember] of [['FirstArraySlice', 'ArraySize'],
        ['FirstWSlice', 'WSize'], ['First2DArrayFace', 'NumCubes']])
    {
        if (!members.includes(firstMember))
        {
            continue;
        }
        first = asked(firstMember, 0);
        // A cube array counts cubes, six faces each, from any face: "all
        // that remain" is as many whole cubes as fit (test_create_shader_resource_view).
        const per = countMember === 'NumCubes' ? 6 : 1;
        const wanted = asked(countMember, ALL_REMAINING);
        const remaining = availableSlices(resource, mip) - first;
        const fits = sliceCountOf(first, wanted === ALL_REMAINING
            ? Math.floor(Math.max(0, remaining) / per) * per : wanted * per,
        availableSlices(resource, mip));
        if (fits === null || fits % per !== 0)
        {
            return null;
        }
        count = fits;
        values[firstMember] = first;
        values[countMember] = fits / per;
    }
    if (resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D
        && !members.includes('FirstWSlice'))
    {
        count = availableSlices(resource, mip);
    }
    if (name === 'TEXTURECUBE')
    {
        count = 6;
    }

    /** @type {Record<string, number>} */
    const reported = { Format: format, ViewDimension: dimensions[name] };
    for (const member of members)
    {
        reported[member] = values[member];
    }
    return { desc: reported, dimensionName: name, range: { mip, levels, first, count } };
}

/**
 * @param {any} resource
 * @param {any} desc
 * @param {Record<string, number>} dimensions
 * @returns {any | null}
 */
function resolveBufferViewDesc(resource, desc, dimensions){
    const extended = desc.ViewDimension === dimensions.BUFFEREX;
    if (desc.ViewDimension !== dimensions.BUFFER && !extended)
    {
        return null;
    }
    // Direct3D 11 names the range FirstElement and NumElements, and may read
    // the buffer raw -- four bytes at a time, through R32_TYPELESS -- or as
    // the structures it was made of, through no format at all.
    const offset = desc.ElementOffset ?? desc.FirstElement ?? 0;
    const width = desc.ElementWidth ?? desc.NumElements;
    const flags = desc.Flags ?? 0;
    const raw = (flags & D3D11_BUFFER_UAV_FLAG.RAW) !== 0;
    const eleven = resource.desc.MiscFlags11 ?? 0;
    const structured = (eleven & D3D11_RESOURCE_MISC.BUFFER_STRUCTURED) !== 0;
    /** @type {number} */
    let size;
    if (raw)
    {
        if (desc.Format !== DXGI_FORMAT.R32_TYPELESS
            || (eleven & D3D11_RESOURCE_MISC.BUFFER_ALLOW_RAW_VIEWS) === 0)
        {
            return null;
        }
        size = 4;
    }
    else if (structured)
    {
        if (desc.Format !== DXGI_FORMAT.UNKNOWN)
        {
            return null;
        }
        size = resource.desc.StructureByteStride ?? 0;
    }
    else
    {
        // A buffer is bytes and carries no format of its own, so there is
        // nothing for the view's format to be a cast *of*: it only has to name
        // a real, concrete format.
        const info = FORMAT_INFO[desc.Format];
        if (!info || info.kind === FORMAT_KIND.TYPELESS)
        {
            return null;
        }
        size = info.bytesPerPixel;
    }
    // The range is elements of the view's format, and every one of them has
    // to lie in the buffer; a width that is missing is no width at all.
    if (!(size >= 1) || !(width >= 1) || (offset + width) * size > resource.desc.ByteWidth)
    {
        return null;
    }
    return {
        Format: desc.Format,
        ViewDimension: desc.ViewDimension,
        dimensionName: 'BUFFER',
        // Both versions' names for the range's two words, and 11's flags.
        ElementOffset: offset,
        ElementWidth: width,
        FirstElement: offset,
        NumElements: width,
        // 10.1's extended view and 11's unordered-access view carry flags.
        ...(extended || desc.Flags !== undefined ? { Flags: flags } : {}),
        elementBytes: size,
    };
}

/**
 * @typedef {Object} ViewOptions
 * @property {any} resource
 * @property {any} desc              The already-resolved description.
 * @property {string} dimensionName  The shape the view looks at, by its enumeration name.
 * @property {ViewRange | null} range  What it reaches; null for a buffer's view.
 * @property {string} iid
 * @property {readonly string[]} [also]  Later versions of the interface it answers to.
 * @property {boolean} [eleven]  A view Direct3D 11 has alone: no Direct3D 10 interface.
 * @property {() => void} retainDevice
 * @property {() => void} releaseDevice
 * @property {() => any} device
 * @property {ResourceStorage} storage
 */

/** A view of a resource: a class, as `ComObject` says. */
class View extends ComObject {
    #options;

    /** @param {ViewOptions} options */
    constructor(options){
        super();
        this.#options = options;
        this.dimensionName = options.dimensionName;
        this.range = options.range;
        /** What it views, for the runtime's own bookkeeping: no reference is taken. */
        this.resource = options.resource;
        /** An append or counter view's hidden count, as a binding last set it. */
        this.hiddenCount = 0;
        /** Whether that count is newer than the one the GPU holds. */
        this.counterSet = false;
    }

    /** @param {number} count  ~0 keeps the count it has */
    setInitialCount(count){
        if (count !== 0xffffffff)
        {
            this.hiddenCount = count >>> 0;
            this.counterSet = true;
        }
    }

    /** @param {{ desc?: any }} out */
    GetDesc(out){
        if (!out)
        {
            return E_INVALIDARG;
        }
        out.desc = this.#options.desc;
        return S_OK;
    }

    /**
     * The one place a view does touch the resource's count: handing the
     * resource back to a caller is a new reference for that caller, which
     * is a different thing from the view holding one of its own.
     *
     * @param {{ resource?: any }} out
     */
    GetResource(out){
        this.#options.resource.addRef();
        out.resource = this.#options.resource;
        return S_OK;
    }

    /** @param {{ device?: any }} out */
    GetDevice(out){
        this.#options.retainDevice();
        out.device = this.#options.device();
        return S_OK;
    }
}

/**
 * @param {ViewOptions} options
 */
export function createView(options){
    return attachCom(new View(options), {
        interfaces: [...(options.eleven ? [IID.ID3D11DeviceChild, IID.ID3D11View]
            : [IID.ID3D10DeviceChild, IID.ID3D10View]), options.iid, ...(options.also ?? [])],
        onFirstRef: view=>{
            options.retainDevice();
            options.storage.retain(options.resource, view);
        },
        onLastRef: options.releaseDevice,
        onGone: view=>options.storage.letGo(options.resource, view),
    });
}

/** The three view kinds, each with its own dimension enumeration, union and bind flag. */
export const VIEW_KINDS = Object.freeze({
    RENDER_TARGET: Object.freeze({
        union: VIEW_UNION.RENDER_TARGET,
        bindFlag: D3D10_BIND.RENDER_TARGET,
        iid: IID.ID3D10RenderTargetView,
    }),
    DEPTH_STENCIL: Object.freeze({
        union: VIEW_UNION.DEPTH_STENCIL,
        bindFlag: D3D10_BIND.DEPTH_STENCIL,
        iid: IID.ID3D10DepthStencilView,
    }),
    SHADER_RESOURCE: Object.freeze({
        union: VIEW_UNION.SHADER_RESOURCE,
        bindFlag: D3D10_BIND.SHADER_RESOURCE,
        iid: IID.ID3D10ShaderResourceView,
        also: Object.freeze([IID.ID3D10ShaderResourceView1]),
    }),
    // Direct3D 11's descriptions of the same views, and its own kind.
    SHADER_RESOURCE11: Object.freeze({
        union: VIEW_UNION.SHADER_RESOURCE11,
        bindFlag: D3D10_BIND.SHADER_RESOURCE,
        iid: IID.ID3D10ShaderResourceView,
        also: Object.freeze([IID.ID3D10ShaderResourceView1]),
    }),
    DEPTH_STENCIL11: Object.freeze({
        union: VIEW_UNION.DEPTH_STENCIL11,
        bindFlag: D3D10_BIND.DEPTH_STENCIL,
        iid: IID.ID3D10DepthStencilView,
    }),
    UNORDERED_ACCESS: Object.freeze({
        union: VIEW_UNION.UNORDERED_ACCESS,
        bindFlag: D3D11_BIND_UNORDERED_ACCESS,
        iid: IID.ID3D11UnorderedAccessView,
        eleven: true,
    }),
});

/**
 * The interface list a texture answers to. A 1D or 2D texture is an
 * `IDXGISurface` only when it is a single subresource -- one mip level and one
 * array slice -- because a surface is one two-dimensional image and a mip chain
 * is not. A program uses exactly that to find out whether it can hand the
 * texture to something that speaks DXGI rather than Direct3D.
 *
 * @param {any} desc
 * @param {string} textureIid
 * @param {number} dimension
 * @returns {string[]}
 */
export function textureInterfaces(desc, textureIid, dimension){
    const base = [IID.ID3D10DeviceChild, IID.ID3D10Resource, IID.IDXGIObject,
        IID.IDXGIDeviceSubObject, IID.IDXGIResource, IID.IDXGIResource1, textureIid];
    const single = dimension !== D3D10_RESOURCE_DIMENSION.TEXTURE3D
        && desc.MipLevels === 1 && (desc.ArraySize ?? 1) === 1;
    return single ? [...base, IID.IDXGISurface, IID.IDXGISurface1] : base;
}

/**
 * @param {any} desc
 * @param {number} dimension
 * @returns {number} the mip level count the resource actually has
 */
export function resolveMipLevels(desc, dimension){
    if (desc.MipLevels !== 0)
    {
        return desc.MipLevels;
    }
    const height = dimension === D3D10_RESOURCE_DIMENSION.TEXTURE1D ? 1 : (desc.Height ?? 1);
    const depth = dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D ? (desc.Depth ?? 1) : 1;
    return fullMipChainLength(desc.Width, height, depth);
}
