/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 11's device contexts over the one device both versions share
 * (`../d3d10/device.js`).
 *
 * Direct3D 10 put the pipeline on the device; Direct3D 11 moved it to a
 * context and left the creates on the device. Here the device keeps both,
 * so the immediate context is the device's pipeline under another
 * interface: each of its calls is the device's method of the same name, the
 * one Direct3D 10's device calls too, and the command ring and a recording
 * see one call either way.
 *
 * A deferred context holds a pipeline of its own, which its getters answer
 * from, and records every call it is given; `FinishCommandList` hands the
 * record over as a command list, which the immediate context plays on the
 * device (`ExecuteCommandList`). A list starts from a cleared pipeline, as
 * the API says one does, and holds a reference on every object it names
 * until it is released.
 */

import { GuestSpan, putBytes } from '../internal/guest-span.js';
import { roomDenied } from '../../../system/byte-range.js';
import { NoRoom, onNow, roomFor } from '../../cache/scratch.js';
import {
    D3D11_DEVICE_CONTEXT, DXGI_ERROR_INVALID_CALL, E_OUTOFMEMORY, E_UNEXPECTED, IID, S_OK,
} from '../d3d10/constants.js';
import { attachCom } from '../d3d10/com.js';

/**
 * The calls a context makes on the pipeline and its resources, past the
 * bindings' own setters and getters (`d3d10/bound.js`): what an immediate
 * context hands to the device and a deferred one records.
 */
const CONTEXT_COMMANDS = Object.freeze([
    'Draw', 'DrawIndexed', 'DrawInstanced', 'DrawIndexedInstanced', 'DrawAuto',
    'DrawInstancedIndirect', 'DrawIndexedInstancedIndirect', 'Dispatch', 'DispatchIndirect',
    'CopySubresourceRegion', 'CopyResource', 'UpdateSubresource', 'CopyStructureCount',
    'ClearRenderTargetView', 'ClearUnorderedAccessViewUint', 'ClearUnorderedAccessViewFloat',
    'ClearDepthStencilView', 'GenerateMips', 'SetResourceMinLOD', 'ResolveSubresource',
    'ClearState', 'Flush', 'ExecuteCommandList',
    // Not Direct3D's: what a buffer mapped on a deferred context was written
    // with, recorded at its Unmap for where the list plays (seam/d3d11.js).
    'WriteMapped',
]);

/** @param {string} name */
const isGetter = name=>/^(?:[A-Z]{2})?Get/.test(name);

/**
 * @typedef {Object} ContextServices
 * @property {() => any} device  the device the context belongs to
 * @property {() => void} retainDevice
 * @property {() => void} releaseDevice
 * @property {(name: string, length: number) => ListBlock} [holds]
 * @property {() => ContextState} state  a context's bindings, fresh
 * @property {readonly string[]} methods  what the device answers of its own
 */

/**
 * What a context has bound (`d3d10/bound.js`). A copy or another's bindings are its own to read.
 *
 * @typedef {{ methods: Record<string, any>, clear: () => void, copy: () => any,
 *     dropCopy: (copied: any) => void, restore: (copied: any) => void,
 *     exchange: (next: any) => any, letGo: (kept: any) => void,
 *     dispose: () => void }} ContextState
 */

/**
 * The context's own methods every context has: what it is, and its device.
 *
 * @param {ContextServices} services @param {number} type @param {number} flags
 */
function contextBase(services, type, flags){
    return {
        GetType: ()=>type,
        GetContextFlags: ()=>flags,
        /** @param {{ device?: any }} out */
        GetDevice(out){
            services.retainDevice();
            out.device = services.device();
            return S_OK;
        },
        // ID3DUserDefinedAnnotation: no tool reads the markers; the API's own
        // answer for "no tool is attached" is -1 from a begin and 0 for status.
        BeginEvent: ()=>-1,
        EndEvent: ()=>-1,
        SetMarker: ()=>{},
        GetStatus: ()=>0,
    };
}

/**
 * The immediate context: the device's pipeline under Direct3D 11's
 * interface. It belongs to the device and starts at no references; the
 * first a program takes holds the device, and the last lets it go.
 *
 * @param {ContextServices} services
 */
export function createImmediateContext(services){
    const device = services.device;
    /**
     * Where a call goes while the device's context state is Direct3D 10's
     * (`SwapDeviceContextState`): Direct3D 11's calls are ignored, and its
     * getters see nothing bound.
     */
    /** @type {Record<string, any> | null} */
    let ignored = null;
    /**
     * Under Direct3D 10's state a getter answers nothing bound -- but for the
     * pixel stage's samplers, which Windows leaves unwritten
     * (test_device_context_state).
     *
     * @param {string} name
     */
    const forward = name=>(/** @type {any[]} */ ...args)=>(device().drawsAsTen?.()
        ? (isGetter(name) && name !== 'PSGetSamplers'
            ? (ignored ??= services.state().methods)[name]?.(...args) : undefined)
        : device()[name](...args));
    /** A call the context state does not decide about. @param {string} name */
    const always = name=>(/** @type {any[]} */ ...args)=>device()[name](...args);
    return attachCom({
        ...Object.fromEntries([...services.methods, ...CONTEXT_COMMANDS]
            .map(name=>[name, forward(name)])),
        ...Object.fromEntries(['Enter', 'Leave', 'SetMultithreadProtected',
            'GetMultithreadProtected', 'SwapDeviceContextState']
            .map(name=>[name, always(name)])),
        ...contextBase(services, D3D11_DEVICE_CONTEXT.IMMEDIATE, 0),
        /** An immediate context has no list to finish. */
        FinishCommandList: ()=>DXGI_ERROR_INVALID_CALL,
        /** Its device, no reference taken: the seam's, for the device's ring. */
        owner: ()=>device(),
        /**
         * Not gone at no references while its device lives: the device hands
         * the same context out again, at the same address.
         */
        get destroyed(){
            return device().refCount === 0;
        },
        /** Its pointer stays the program's while the device lives. */
        reachable(){
            return device().refCount > 0;
        },
    }, {
        interfaces: [IID.ID3D11DeviceChild, IID.ID3D11DeviceContext, IID.ID3D11DeviceContext1,
            IID.ID3D10Multithread, IID.ID3DUserDefinedAnnotation],
        implicit: true,
        onFirstRef: services.retainDevice,
        onLastRef: services.releaseDevice,
    });
}

/**
 * Every object a call names, each counted once more.
 *
 * @param {any[]} args @param {(object: any) => void} each
 */
function objectsIn(args, each){
    for (const arg of args)
    {
        if (Array.isArray(arg))
        {
            objectsIn(arg, each);
        }
        else if (arg && typeof arg === 'object' && typeof arg.addRef === 'function')
        {
            each(arg);
        }
    }
}

/** @typedef {import('../../cache/scratch.js').Held} ListBlock */

const EMPTY_BYTES = new Uint8Array(0);

/** The calls, resources and byte ranges transferred together at FinishCommandList. */
class CommandBatch {
    /** @type {[string, any[]][]} */
    calls = [];
    /** @type {ListBlock[]} */
    blocks = [];
    used = 0;
    failed = false;
    /** The references the call being recorded has taken. */
    retained = 0;
    /** @param {any} object */
    retain = object=>{
        object.addRef();
        this.retained++;
    };

    /**
     * @param {ContextServices['holds']} holds @param {ContextState} state
     * @param {any} [start]  a copy of the state's bindings, the batch's to drop
     */
    constructor(holds, state, start = null){
        this.holds = holds;
        this.state = state;
        this.start = start;
    }

    /** @param {number} length */
    room(length){
        if (length === 0)
        {
            return EMPTY_BYTES;
        }
        // Pack small vectors into the cache grain already held. Each vector
        // can then be read as its original scalar type, up to 64 bits.
        let block = this.blocks.at(-1);
        let at = Math.ceil(this.used / 8) * 8;
        if (!block || at + length > block.bytes.length)
        {
            if (!this.holds)
            {
                throw new TypeError('a deferred context requires the device cache');
            }
            block = this.holds('d3d11/lists', roomFor(length));
            block.renewed = this.renewed;
            this.blocks.push(block);
            at = 0;
        }
        this.used = at + length;
        return block.bytes.subarray(at, this.used);
    }

    /** The bytes saved are views of the blocks, in one memory all. @param {ArrayBufferLike} buffer */
    renewed = buffer=>{
        for (const [, args] of this.calls)
        {
            args.forEach((arg, at)=>{
                args[at] = ArrayBuffer.isView(arg) && arg !== EMPTY_BYTES ? onNow(arg, buffer)
                    : arg;
            });
        }
    };

    /** @param {any} arg */
    save(arg){
        if (arg instanceof GuestSpan || arg instanceof Uint8Array)
        {
            const bytes = this.room(arg.length);
            putBytes(bytes, 0, arg);
            return bytes;
        }
        if (!ArrayBuffer.isView(arg))
        {
            return arg;
        }
        const bytes = this.room(arg.byteLength);
        putBytes(bytes, 0, new Uint8Array(arg.buffer, arg.byteOffset, arg.byteLength));
        const Type = /** @type {any} */ (arg).constructor;
        return arg instanceof DataView ? new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
            : new Type(bytes.buffer, bytes.byteOffset, bytes.length / Type.BYTES_PER_ELEMENT);
    }

    /** @param {number} count */
    trim(count){
        while (this.blocks.length > count)
        {
            this.blocks.pop()?.release();
        }
    }

    /** Gives back what the call that failed had taken. @param {any[]} args */
    unretain(args){
        objectsIn(args, object=>{
            if (this.retained-- > 0)
            {
                object.release();
            }
        });
    }

    /** @param {string} name @param {any[]} args */
    record(name, args){
        if (this.failed)
        {
            return;
        }
        const count = this.blocks.length;
        const used = this.used;
        this.retained = 0;
        try
        {
            for (let i = 0; i < args.length; i++)
            {
                args[i] = this.save(args[i]);
            }
            objectsIn(args, this.retain);
            this.calls.push([name, args]);
        }
        catch (e){
            this.unretain(args);
            this.trim(count);
            this.used = used;
            if (!(e instanceof NoRoom) && !roomDenied(e))
            {
                throw e;
            }
            // Recording methods return void. Report the failure at Finish
            // and never hand a partial command list to the application.
            this.failed = true;
            this.dispose();
        }
    }

    dispose(){
        this.trim(0);
        for (const [, args] of this.calls)
        {
            objectsIn(args, object=>object.release());
        }
        this.calls.length = 0;
        if (this.start)
        {
            this.state.dropCopy(this.start);
            this.start = null;
        }
    }
}

/**
 * A finished command list: the calls in order, and the objects they name
 * held until it is released, with the bindings it starts from (held too).
 *
 * @param {ContextServices} services @param {CommandBatch} batch
 */
function createCommandList(services, batch){
    return attachCom({
        calls: batch.calls,
        start: batch.start,
        GetContextFlags: ()=>0,
        /** @param {{ device?: any }} out */
        GetDevice(out){
            services.retainDevice();
            out.device = services.device();
            return S_OK;
        },
    }, {
        interfaces: [IID.ID3D11DeviceChild, IID.ID3D11CommandList],
        onFirstRef: services.retainDevice,
        onLastRef: ()=>{
            batch.dispose();
            services.releaseDevice();
        },
    });
}

/**
 * A deferred context: a pipeline of its own, every call recorded.
 *
 * @param {ContextServices} services @param {number} flags
 */
export function createDeferredContext(services, flags){
    const state = services.state();
    let batch = new CommandBatch(services.holds, state);
    /** @param {string} name @param {any[]} args */
    const record = (name, args)=>batch.record(name, args);
    /** @type {Record<string, Function>} */
    const setters = {};
    for (const [name, method] of Object.entries(state.methods))
    {
        setters[name] = isGetter(name)
            ? method
            : (/** @type {any[]} */ ...args)=>{
                method(...args);
                record(name, args);
            };
    }
    return attachCom({
        ...setters,
        ...Object.fromEntries(CONTEXT_COMMANDS.map(name=>[name,
            (/** @type {any[]} */ ...args)=>{
                record(name, args);
            }])),
        ...contextBase(services, D3D11_DEVICE_CONTEXT.DEFERRED, flags),
        ClearState(){
            state.clear();
            record('ClearState', []);
        },
        /** A deferred context has nothing to send to the GPU. */
        Flush(){
        },
        /**
         * A deferred context keeps no context state to swap: it is left as it
         * is and answers none before (Wine's test_deferred_context_swap_state).
         *
         * @param {any} next @param {{ previous?: any } | null} out
         */
        SwapDeviceContextState(next, out){
            if (out)
            {
                out.previous = null;
            }
        },
        /**
         * A query begun and ended in a list is begun and ended where it plays.
         *
         * @param {any} query
         */
        Begin(query){
            record('Begin', [query]);
        },
        /**
         * A list played into this one is recorded; the bindings here are
         * then kept, or cleared, as on the immediate context
         * (test_deferred_context_state).
         *
         * @param {any} list @param {boolean} restore
         */
        ExecuteCommandList(list, restore){
            record('ExecuteCommandList', [list, restore]);
            if (!restore)
            {
                state.clear();
            }
        },
        /** @param {any} query */
        End(query){
            record('End', [query]);
        },
        /**
         * What was recorded, handed over as a command list; the context starts
         * again from a cleared pipeline unless it is asked to keep its own.
         *
         * @param {boolean} restore @param {{ list?: any }} out
         */
        FinishCommandList(restore, out){
            const finished = batch;
            const start = restore ? state.copy() : null;
            batch = new CommandBatch(services.holds, state, start);
            if (!restore)
            {
                state.clear();
            }
            if (!out || finished.failed)
            {
                finished.dispose();
                if (out)
                {
                    out.list = null;
                }
                return finished.failed ? E_OUTOFMEMORY : E_UNEXPECTED;
            }
            let list;
            try
            {
                list = createCommandList(services, finished);
                out.list = list;
                return S_OK;
            }
            catch (e){
                if (list)
                {
                    list.release();
                }
                else
                {
                    finished.dispose();
                }
                throw e;
            }
        },
    }, {
        interfaces: [IID.ID3D11DeviceChild, IID.ID3D11DeviceContext, IID.ID3D11DeviceContext1,
            IID.ID3DUserDefinedAnnotation],
        onFirstRef: services.retainDevice,
        onLastRef: ()=>{
            state.dispose();
            batch.dispose();
            services.releaseDevice();
        },
    });
}
