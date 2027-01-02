/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The reference counting and interface identity every DXGI and Direct3D 10
 * object shares.
 *
 * It is attached to an object that already exists rather than wrapping one,
 * for a reason that is the whole point of COM identity: `QueryInterface` and
 * `GetParent` have to hand back *the* object a program can compare against the
 * one it already holds. A wrapper around a counted core hands back the core
 * instead, and every `parent == adapter` test a program makes then fails.
 *
 * Two lifetimes are expressed here. An ordinary object arrives with one
 * reference, held by whoever asked for it. An **implicit** one -- an adapter
 * enumerated out of a factory, a back buffer obtained from a swap chain --
 * starts at zero, because it belongs to its owner rather than to the caller;
 * what its count actually drives is the *owner's* count, which is why the
 * first-reference and last-reference hooks exist.
 */

import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { GuestSpan } from '../../../system/byte-source.js';
import { verifyGuestRange } from '../../../system/port.js';
import {
    D3D11_TWIN, DXGI_ERROR_MORE_DATA, DXGI_ERROR_NOT_FOUND, E_INVALIDARG, E_NOINTERFACE, IID,
    E_OUTOFMEMORY, S_FALSE, S_OK,
} from './constants.js';

/** Borrowed only for the SetPrivateData call. The entry owns the final range. */
export class PrivateInput extends GuestSpan {
    /**
     * @param {import('../../../system/port.js').Port} guest @param {number} address
     * @param {number} size @param {import('../../../system/byte-range.js').ByteRun} run
     */
    constructor(guest, address, size, run){
        super(guest, address, size);
        verifyGuestRange(guest, address, size);
        this.run = run;
    }
}

/**
 * @typedef {Object} PrivateDataQuery
 * @property {number | null} size     What the caller has room for; null for no size pointer.
 * @property {boolean} wantsData      Whether the caller supplied somewhere to put it.
 * @property {4 | 8} [pointerBytes]  An interface entry's size, the caller's pointer: 4 if absent.
 */

/**
 * @typedef {Object} PrivateDataAnswer
 * @property {number} hr
 * @property {number} size            How big the entry is, which a too-small caller learns.
 * @property {Uint8Array | null} [data]
 * @property {any} [object]           An interface entry, with a reference taken for the caller.
 * @property {number} [pointer]        The interface pointer it was stored through, or 0.
 */

/**
 * The per-object store behind `SetPrivateData` and its two companions.
 *
 * A program keeps its own bookkeeping on Direct3D objects this way -- a debug
 * name, a back-pointer to its own wrapper -- and reads it back later, so the
 * store is part of every object rather than a nicety. The rules are the ones
 * the runtime observably follows: a null pointer with any size is a clear,
 * which answers `S_FALSE` when there was nothing to clear; a null *interface*
 * is not a clear but an entry whose value is null; an interface entry holds a
 * reference and reports the size of a pointer.
 */
export function createPrivateData(){
    /**
     * @type {Map<string, { data: Uint8Array | null, object: any, isInterface: boolean,
     *     pointer?: number, range?: ByteRange }>}
     */
    const entries = new Map();

    /** @param {string} guid */
    const drop = guid=>{
        const held = entries.get(guid);
        if (!held)
        {
            return false;
        }
        entries.delete(guid);
        held.range?.dispose();
        held.object?.release();
        return true;
    };

    return {
        /** Lets every entry go, an interface's reference with it: the object is gone. */
        clear(){
            for (const guid of [...entries.keys()])
            {
                drop(guid);
            }
        },

        /**
         * @param {string} guid
         * @param {number} size
         * @param {Uint8Array | PrivateInput | null} data
         * @returns {number}
         */
        SetPrivateData(guid, size, data){
            if (!data)
            {
                return drop(guid) ? S_OK : S_FALSE;
            }
            if (data instanceof PrivateInput)
            {
                const range = new ByteRange(data.run);
                try
                {
                    range.reserve(size);
                    data.guest.snapshot(data.address, size, range.bytes);
                }
                catch (e){
                    range.dispose();
                    if (roomDenied(e))
                    {
                        return E_OUTOFMEMORY;
                    }
                    throw e;
                }
                drop(guid);
                entries.set(guid, { data: range.bytes, range, object: null, isInterface: false });
            }
            else
            {
                const bytes = data.slice(0, size);
                drop(guid);
                entries.set(guid, { data: bytes, object: null, isInterface: false });
            }
            return S_OK;
        },

        /**
         * @param {string} guid
         * @param {any} object  Null stores a null interface rather than clearing.
         * @param {number} [pointer]  the interface pointer the program gave, which a
         *     get hands back as it was: an object has one per interface
         * @returns {number}
         */
        SetPrivateDataInterface(guid, object, pointer = 0){
            if (object)
            {
                object.addRef();
            }
            drop(guid);
            entries.set(guid, { data: null, object: object ?? null, isInterface: true,
                pointer });
            return S_OK;
        },

        /**
         * @param {string} guid
         * @param {PrivateDataQuery} query
         * @returns {PrivateDataAnswer}
         */
        GetPrivateData(guid, query){
            if (query.size === null)
            {
                return { hr: E_INVALIDARG, size: 0 };
            }
            const held = entries.get(guid);
            if (!held)
            {
                return { hr: DXGI_ERROR_NOT_FOUND, size: 0 };
            }
            const size = held.isInterface ? query.pointerBytes ?? 4
                : /** @type {Uint8Array} */ (held.data).length;
            if (!query.wantsData)
            {
                return { hr: S_OK, size };
            }
            if (query.size < size)
            {
                return { hr: DXGI_ERROR_MORE_DATA, size };
            }
            if (held.isInterface)
            {
                if (held.object)
                {
                    held.object.addRef();
                }
                return { hr: S_OK, size, object: held.object, pointer: held.pointer ?? 0 };
            }
            return { hr: S_OK, size, data: held.data };
        },
    };
}

/**
 * @typedef {Object} ComAttachOptions
 * @property {readonly string[]} interfaces  IUnknown is added; the rest are declared.
 * @property {any} [parent]                  What `GetParent` answers with.
 * @property {boolean} [implicit]            Start at zero references.
 * @property {(object: any) => void} [onFirstRef]  Also of one that comes back from none.
 * @property {() => void} [onLastRef]
 * @property {(object: any) => void} [onGone]  No reference and no binding left.
 * @property {(iid: string) => boolean} [also]  Interfaces it has come to answer to since.
 */

/**
 * An object's count, kept on the host or in a word of guest memory the
 * bridge gives it (`seam/com.js`'s `createCountCells`, `place`): there the
 * guest's own AddRef and Release (`bridge/internal/vtable.js`, `COUNT_CODE`)
 * move it without coming into the host, and only a crossing of zero is the
 * host's. Direct3D 10 and 11 programs take and give back references to
 * buffers, views and blobs hundreds of times a frame; each was a crossing.
 * A move here is a compare-exchange: the guest's AddRef and Release on
 * another executor move a placed count meanwhile.
 */
class PlacedCount {
    #kept;
    /** @type {{ address: number, read: () => number, write: (value: number) => void,
     *     exchange?: (expected: number, value: number) => number } | null} */
    #cell = null;
    #of;

    /** @param {number} value @param {{ bound?: number }} of  the object counted */
    constructor(value, of){
        this.#kept = value;
        this.#of = of;
    }

    get value(){
        return this.#cell ? this.#cell.read() >>> 0 : this.#kept;
    }

    /** No reference left and nothing binding it: its cell may go to another object. */
    get destroyed(){
        return this.value === 0 && !(/** @type {number} */ (this.#of.bound) > 0);
    }

    /**
     * The count moved by `step`, unless it is 0 and the step down.
     *
     * @param {number} step  1 or -1
     * @returns {{ was: number, now: number }}
     */
    move(step){
        for (;;)
        {
            const was = this.value;
            if (was === 0 && step < 0)
            {
                return { was, now: 0 };
            }
            const now = (was + step) >>> 0;
            const cell = this.#cell;
            if (cell === null)
            {
                this.#kept = now;
                return { was, now };
            }
            if (cell.exchange === undefined)
            {
                cell.write(now);
                return { was, now };
            }
            if ((cell.exchange(was, now) >>> 0) === was)
            {
                return { was, now };
            }
        }
    }

    /** @param {{ address: number, read: () => number, write: (value: number) => void } | null} cell */
    place(cell){
        const value = this.value;
        this.#cell = cell;
        if (cell)
        {
            cell.write(value);
        }
        else
        {
            this.#kept = value;
        }
    }

    get placed(){
        return this.#cell?.address ?? 0;
    }
}

/** Where an object keeps what counts and names it: no property a program's walk meets. */
const COM = Symbol('com');

/**
 * The interfaces each list names, its Direct3D 11 twins and IUnknown with them, made once.
 *
 * @type {Map<string, ReadonlySet<string>>}
 */
const interfaceSets = new Map();
/** @param {readonly string[]} named */
const interfacesOf = named=>{
    const key = named.join();
    let interfaces = interfaceSets.get(key);
    if (!interfaces)
    {
        interfaces = new Set([IID.IUnknown, ...named.flatMap(id=>
            (D3D11_TWIN[id] ? [id, D3D11_TWIN[id]] : [id]))]);
        interfaceSets.set(key, interfaces);
    }
    return interfaces;
};

/** What `attachCom` keeps of one object. */
class ComState {
    /** @param {any} target @param {ComAttachOptions} options */
    constructor(target, options){
        this.options = options;
        this.interfaces = interfacesOf(options.interfaces);
        this.counter = new PlacedCount(options.implicit ? 0 : 1, target);
        /**
         * Made when a program first keeps something on the object, which few do.
         *
         * @type {ReturnType<typeof createPrivateData> | null}
         */
        this.data = null;
    }

    get privateData(){
        return this.data ??= createPrivateData();
    }
}

/**
 * The reference counting and the interfaces of every object `attachCom` was given, or is a
 * class over: methods of a prototype, the object's own part in one record. Closures and
 * defined properties of each object's own were three kilobytes a view.
 */
export class ComObject {
    /** `attachCom` puts it there. */
    [COM] = /** @type {ComState} */ (/** @type {unknown} */ (null));

    /** What a renderer that draws by numbers knows it by, and who is told as the program's last
     * reference goes, and as it has one again by way of a view or of what is bound. */
    drawnAs = 0;
    /** @type {((object: any) => void) | null} */
    drawnGone = null;
    /** @type {((object: any) => void) | null} */
    drawnAgain = null;
    /** How often contexts bind it: those that keep their bindings as objects here, and those that
     * keep them by numbers in `boundIn`, `boundAs` its own there (`bound.js`). */
    boundHere = 0;
    boundAs = 0;
    /** @type {{ holdsOf: (number: number) => number, gone: (object: any) => void,
     *     again: (object: any) => void } | null} */
    boundIn = null;

    get bound(){
        return this.boundHere + (this.boundIn === null ? 0 : this.boundIn.holdsOf(this.boundAs));
    }
    set bound(count){
        this.boundHere = count - (this.boundIn === null ? 0
            : this.boundIn.holdsOf(this.boundAs));
    }

    get refCount(){
        return this[COM].counter.value;
    }

    /** The count, which the bridge places in guest memory (`seam/com.js`, `countCell`). */
    get counter(){
        return this[COM].counter;
    }

    /**
     * Gone at no references, unless a context still keeps it bound (Direct3D
     * 11's), or the object says otherwise itself.
     */
    get destroyed(){
        return this[COM].counter.destroyed;
    }

    /**
     * The bridge keeps an interface whose count went to zero published
     * while the object is still reachable: here, while it is bound.
     */
    reachable(){
        return /** @type {any} */ (this).bound > 0;
    }

    /**
     * A context can hold an object after Release returns zero. A getter
     * can also give the program a new reference before the last unbind.
     */
    unbound(){
        const { counter, data, options } = this[COM];
        if (counter.destroyed)
        {
            data?.clear();
            options.onGone?.(this);
            this.drawnGone?.(this);
            this.boundIn?.gone(this);
        }
    }

    /** @param {string} iid */
    supports(iid){
        const { interfaces, options } = this[COM];
        return interfaces.has(iid) || options.also?.(iid) === true;
    }

    addRef(){
        const { counter, options } = this[COM];
        const { was, now } = counter.move(1);
        if (was === 0)
        {
            options.onFirstRef?.(this);
            this.drawnAgain?.(this);
            this.boundIn?.again(this);
        }
        return now;
    }

    release(){
        const { counter, options } = this[COM];
        const { was, now } = counter.move(-1);
        if (was === 0)
        {
            return 0;
        }
        if (now === 0)
        {
            options.onLastRef?.();
            this.unbound();
        }
        return now;
    }

    /**
     * @param {string} iid
     * @param {{ object?: any }} out
     * @returns {number}
     */
    QueryInterface(iid, out){
        if (!this.supports(iid))
        {
            // Cleared on failure: callers read the out pointer back without
            // checking and would otherwise follow whatever it held before.
            out.object = null;
            return E_NOINTERFACE;
        }
        this.addRef();
        out.object = this;
        return S_OK;
    }

    /**
     * @param {string} iid
     * @param {{ parent?: any }} out
     * @returns {number}
     */
    GetParent(iid, out){
        const { parent } = this[COM].options;
        if (!parent || !parent.supports(iid))
        {
            out.parent = null;
            return E_NOINTERFACE;
        }
        parent.addRef();
        out.parent = parent;
        return S_OK;
    }

    /** @param {string} guid @param {number} size @param {Uint8Array | PrivateInput | null} data */
    SetPrivateData(guid, size, data){
        return this[COM].privateData.SetPrivateData(guid, size, data);
    }

    /** @param {string} guid @param {any} object @param {number} [pointer] */
    SetPrivateDataInterface(guid, object, pointer = 0){
        return this[COM].privateData.SetPrivateDataInterface(guid, object, pointer);
    }

    /** @param {string} guid @param {PrivateDataQuery} query @returns {PrivateDataAnswer} */
    GetPrivateData(guid, query){
        return this[COM].privateData.GetPrivateData(guid, query);
    }
}

/**
 * Gives an object its count and its interfaces: a literal takes `ComObject` as its prototype,
 * an object of a class over it has it already.
 *
 * @template T
 * @param {T} target
 * @param {ComAttachOptions} options
 * @returns {T & Omit<ComObject, 'counter'> & { counter: any }}
 */
export function attachCom(target, options){
    const object = /** @type {any} */ (target);
    if (!(object instanceof ComObject))
    {
        Object.setPrototypeOf(object, ComObject.prototype);
        object.drawnAs = 0;
        object.drawnGone = null;
        object.drawnAgain = null;
        object.boundHere = 0;
        object.boundAs = 0;
        object.boundIn = null;
    }
    Object.defineProperty(object, COM, { value: new ComState(object, options) });
    if (!options.implicit)
    {
        options.onFirstRef?.(object);
    }
    return object;
}
