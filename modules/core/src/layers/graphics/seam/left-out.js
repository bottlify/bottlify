/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls that read values a recording device may not have: it leaves out of its ring the
 * setters whose values only the device that draws reads (`CommandEntry.knownFrom`). Before the
 * first call that needs them here - a getter the guest's block does not answer, a state block
 * made, whose Apply writes them into that block - the values are asked of the device that draws,
 * and every ring is played whole from then on.
 */

/** @typedef {{ devices: number, whole: Record<string, number> }} LeftOutTally */

/** @returns {LeftOutTally} */
export const leftOutTally = ()=>({ devices: 0, whole: {} });

/** The tally as a report's line. @param {LeftOutTally} tally */
export const leftOutLine = ({ devices, whole })=>{
    const named = Object.entries(whole);
    const count = named.reduce((sum, [, times])=>sum + times, 0);
    return `${devices} recording, ${count} played whole${count === 0 ? ''
        : ` (${named.map(([name, times])=>`${name} ${times}`).join(', ')})`}`;
};

/**
 * @param {LeftOutTally} tally
 * @param {(api: string, detail: string, severity: 'loss') => void} [divergence]
 */
export function createLeftOut(tally, divergence){
    /** The devices whose values are on their way. @type {WeakMap<object, Promise<void>>} */
    const asking = new WeakMap();
    /**
     * The values asked until none was set meanwhile, by another thread's ring.
     *
     * @param {any} device @param {string} name @returns {Promise<void> | void}
     */
    const ask = (device, name)=>{
        /** @param {any} values @returns {Promise<void> | void} */
        const take = values=>{
            if (!values)
            {
                divergence?.('Direct3D', `${name} needs state the graphics worker did not answer`
                    + ' for: it reads what the device last had here', 'loss');
                return;
            }
            return device.takeStateValues(values) ? undefined : ask(device, name);
        };
        const values = device.stateValues();
        return values instanceof Promise ? values.then(take) : take(values);
    };
    /**
     * @param {any} device @param {string} name  the call that needs them
     * @returns {Promise<void> | null}  null where they are here
     */
    const valuesFor = (device, name)=>{
        const under = asking.get(device);
        if (under)
        {
            return under;
        }
        const state = device.playWhole?.() ?? 'whole';
        if (state === 'whole')
        {
            return null;
        }
        tally.whole[name] = (tally.whole[name] ?? 0) + 1;
        const answered = state === 'behind' ? ask(device, name) : undefined;
        if (!(answered instanceof Promise))
        {
            return null;
        }
        const settled = answered.finally(()=>asking.delete(device));
        asking.set(device, settled);
        return settled;
    };
    return {
        /**
         * `methods` with those named in `needs` made once the device has its values.
         *
         * @param {Record<string, (device: any, args: number[]) => any>} methods
         * @param {Record<string, true | ((device: any) => boolean)>} needs  or whether for a device
         */
        withValues: (methods, needs)=>Object.fromEntries(Object.entries(methods)
            .map(([name, method])=>{
                const need = needs[name];
                return [name, need === undefined ? method
                    : (/** @type {any} */ device, /** @type {number[]} */ args)=>{
                        const waited = need === true || need(device) ? valuesFor(device, name)
                            : null;
                        return waited ? waited.then(()=>method(device, args))
                            : method(device, args);
                    }];
            })),
    };
}
