/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { dueAfter } from '../../../system/guest-time.js';

/**
 * Work of the system's own at a moment of the guest's clock, whatever the program's threads are
 * doing. Each call has a timer to itself while it waits: one shared by all let the next caller
 * take the last one's away. A timer that has fired serves the next call.
 *
 * @param {{ createTimer: (options: { name: string }) => any, timeNow: () => number,
 *     armTimer: (timer: any, due: number, period: number, fired: () => void) => boolean }} kernel
 * @param {string} name
 * @returns {(delay: number, fire: () => void) => boolean}  false when there is no clock
 */
export function createCallLater(kernel, name){
    /** @type {any[]} */
    const idle = [];
    return (delay, fire)=>{
        const timer = idle.pop() ?? kernel.createTimer({ name });
        if (timer === null)
        {
            return false;
        }
        const armed = kernel.armTimer(timer, dueAfter(kernel.timeNow(), delay), 0, ()=>{
            idle.push(timer);
            fire();
        }) === true;
        if (!armed)
        {
            idle.push(timer);
        }
        return armed;
    };
}
