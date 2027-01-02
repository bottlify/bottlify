/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createComObject } from '../ole32/objects.js';
import { UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls } from './device.js';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;

/**
 * The objects D3DX makes on a program's device - a font, a sprite, a line, a target to
 * render into: each holds a reference on its device from its creation to its last Release.
 */

/**
 * @typedef {import('./device.js').DeviceHost & {
 *     currentThread?: () => any,
 *     vtables?: { publish: (object: any, interfaceId: string) => number } }} DeviceObjectHost
 */

/**
 * @typedef {Object} DeviceObjectSpec
 * @property {import('../ole32/objects.js').ComInterfaceDescriptor} descriptor
 * @property {any} state  `device` is added to it.
 * @property {(state: any, thread: any) => Promise<void>} [letGo]
 *     What else it holds in the guest, released as its last reference goes.
 * @property {(state: any) => void} [destroy]  What the layer holds for it.
 */

/** @param {DeviceObjectHost} host */
export function createDeviceObjects(host){
    const { guest } = host;
    const { method } = createDeviceCalls(host);
    /** Objects by the interface pointer a program holds. @type {Map<number, any>} */
    const byPointer = new Map();

    /**
     * An object on `device`, its pointer written to `out`, which a refusal leaves as it was.
     *
     * @param {number} device @param {number} out @param {() => DeviceObjectSpec} make
     * @param {any} [thread]  Whose call it answers, given past an await.
     * @returns {number | Promise<number>}  An HRESULT.
     */
    const create = (device, out, make, thread = host.currentThread?.())=>{
        if (device === 0 || out === 0 || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        const { descriptor, state, letGo, destroy } = make();
        state.device = device;
        let pointer = 0;
        const object = createComObject(descriptor.id, { interfaces: [descriptor], state,
            // Asked for inside the Release that ends the object: the thread is its caller's.
            lastRelease: ()=>{
                const last = host.currentThread?.();
                return (async()=>{
                    await null;
                    await letGo?.(state, last);
                    await method(last, device, UNKNOWN_RELEASE, []);
                })();
            },
            destroy: ()=>{
                byPointer.delete(pointer);
                destroy?.(state);
            } });
        pointer = host.vtables.publish(object, descriptor.id);
        if (pointer === 0)
        {
            object.release();
            return E_OUTOFMEMORY;
        }
        byPointer.set(pointer, object);
        guest.setPtr(out, pointer);
        return Promise.resolve().then(()=>method(thread, device, UNKNOWN_ADDREF, []))
            .then(()=>D3D_OK);
    };

    /** GetDevice, the first method of each: a reference the caller releases. */
    const getDevice = Object.freeze({ sig: 'HRESULT GetDevice(LPDIRECT3DDEVICE9 *ppDevice)',
        name: 'GetDevice',
        invoke: (/** @type {any} */ object, /** @type {number[]} */ [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            const { device } = object.state;
            guest.setPtr(out, device);
            const thread = host.currentThread?.();
            return Promise.resolve().then(()=>method(thread, device, UNKNOWN_ADDREF, []))
                .then(()=>D3D_OK);
        } });

    return { create, getDevice,
        /** @param {number} pointer */
        objectAt: pointer=>byPointer.get(pointer) ?? null };
}
