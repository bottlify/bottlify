/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Setting or resetting a kernel event by the handle a program gave, for the
 * libraries that do it on the program's behalf (an I/O completion, a wave
 * buffer done, a WSA event, DXGI's latency object). Windows answers
 * SetEvent on a bad handle with ERROR_INVALID_HANDLE and FALSE; these callers
 * are internal and have no thread whose last error to set, so the answer is
 * the same FALSE and the bad handle is said as a divergence - the I/O goes on,
 * but the program's mistake is no longer silent.
 *
 * Only the lookup is the program's mistake. What the kernel does with a
 * resolved event is not guarded, so a fault there is still a fault.
 *
 * @param {{
 *     handles: { resolve: (handle: number, type?: string) => any },
 *     setEvent: (event: any) => any,
 *     resetEvent: (event: any) => any,
 * }} kernel
 * @param {((api: string, detail: string) => void) | undefined} divergence
 * @returns {{ set: (handle: number) => boolean, reset: (handle: number) => boolean }}
 */
export function createEventSignals(kernel, divergence){
    /**
     * @param {'SetEvent' | 'ResetEvent'} api
     * @param {(event: any) => any} act
     * @param {number} handle
     */
    const apply = (api, act, handle)=>{
        let event;
        try
        {
            event = kernel.handles.resolve(handle, 'event');
        }
        catch (e){
            divergence?.(api, `${e instanceof Error ? e.message : String(e)}: `
                + 'answered FALSE, ERROR_INVALID_HANDLE');
            return false;
        }
        act(event);
        return true;
    };
    const setIt = (/** @type {any} */ event)=>kernel.setEvent(event);
    const resetIt = (/** @type {any} */ event)=>kernel.resetEvent(event);
    return {
        set: handle=>apply('SetEvent', setIt, handle),
        reset: handle=>apply('ResetEvent', resetIt, handle),
    };
}
