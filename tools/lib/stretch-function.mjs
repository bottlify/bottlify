/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One function of a recorded stretch, alone: the stretch is played up to an entry of it, and the
 * function is called from there again and again with the registers and the memory it had. A loop
 * of the guest's own calls it, so a short function is not measured as the way into the host.
 */

import { formOf, playStretch } from '../../modules/core/src/layers/cpu/internal/stretch.js';

/** @typedef {import('./stretch-host.mjs').Stretch} Stretch */

const FRAME = 65536;
const PAGE = 4096;
const INT3 = 0xcc;
/** Where in the loop's own frame its data lies: the registers, the SSE ones, the count. */
const DATA = 0x1000;
const SSE = DATA + 0x100;
const COUNT = DATA + 0x200;
const SSE_KEPT = 6;
/** The host's slice, and how many times a call's first length one may take before it is lost. */
const SLICE = 1e8;
const LOST = 50;

/** @param {number} value  as four bytes, low first */
const word = value=>[value, value >> 8, value >> 16, value >> 24].map(byte=>byte & 255);

/**
 * The loop: every register from the data, the call, the count down, an int3 at its end.
 *
 * @param {number} at  where it lies @param {number} entry @param {boolean} long
 */
function loopAt(at, entry, long){
    /** @type {number[]} */
    const code = [];
    // [disp32]: with a SIB of no base in 64-bit code, where the short form is relative to RIP.
    const from = (/** @type {number} */ register, /** @type {number} */ address)=>(long
        ? [register << 3 | 4, 0x25, ...word(address)] : [register << 3 | 5, ...word(address)]);
    for (let k = 0; k < (long ? 16 : 8); k++)
    {
        long && code.push(k > 7 ? 0x4c : 0x48);
        code.push(0x8b, ...from(k & 7, at + DATA + k * (long ? 8 : 4)));
    }
    for (let k = 0; k < SSE_KEPT; k++)
    {
        code.push(0x0f, 0x10, ...from(k, at + SSE + k * 16));
    }
    code.push(0xe8, ...word(entry - (at + code.length + 5)));
    code.push(0xff, ...from(1, at + COUNT)); // dec
    code.push(0x0f, 0x85, ...word(-(code.length + 6))); // jnz
    return { end: at + code.length, code: Uint8Array.of(...code, INT3),
        instructions: (long ? 16 : 8) + SSE_KEPT + 3 };
}

/** A frame the stretch has not, below 2 GiB and as near the entry as one is.
 * @param {Stretch['header']} header @param {number} entry */
function freeFrame({ frames }, entry){
    const taken = new Set(frames);
    const near = Math.floor(entry / FRAME);
    for (let away = 1; away < 0x8000; away++)
    {
        for (const frame of [near - away, near + away])
        {
            if (frame > 0 && frame < 0x8000 && !taken.has(frame))
            {
                return frame;
            }
        }
    }
    throw new Error(`not measured: no free memory below 2 GiB within a call of 0x${
        entry.toString(16)}`);
}

/**
 * @param {any} host  a bare one, of `stretchHost` @param {Stretch} record
 * @param {{ entry: number, from?: number }} options  `from`: the crossing past which the entry
 *     is waited for
 */
export function functionOf(host, record, { entry, from = 1 }){
    const form = formOf(record.header.config);
    const { long } = form;
    const name = `0x${entry.toString(16)}`;
    const entered = new Error('entered');
    /** Asked first of every fault: whether it is this one's own.
     * @type {(fault: any) => boolean} */
    let own = ()=>false;
    const onFault = host.onFault.bind(host);
    host.onFault = (/** @type {(fault: any) => boolean} */ handler)=>onFault(
        (/** @type {any} */ fault)=>own(fault) || handler(fault));
    // An int3 is told at its own address or past it, by the tier that met it.
    const standsAt = (/** @type {number} */ address)=>[address, address + 1]
        .includes(form.eip(host));
    let crossings = 0;
    let first = -1;
    own = ()=>{
        if (first >= 0 && standsAt(entry))
        {
            throw entered;
        }
        return false;
    };
    try
    {
        playStretch(host, record, { proof: false, crossed: ()=>{
            if (++crossings >= from && first < 0)
            {
                first = host.readPhysical(entry, 1)[0];
                host.writePhysical(entry, Uint8Array.of(INT3));
            }
        } });
    }
    catch (e){
        if (e !== entered)
        {
            throw e;
        }
    }
    if (first < 0 || !standsAt(entry))
    {
        throw new Error(`not measured: ${name} is not entered past crossing ${from}`);
    }
    host.writePhysical(entry, Uint8Array.of(first));

    const at = freeFrame(record.header, entry) * FRAME;
    const loop = loopAt(at, entry, long);
    const state = form.read(host, new Uint8Array(form.bytes));
    const width = long ? 8 : 4;
    const data = new Uint8Array(COUNT - DATA);
    data.set(state.subarray(0, width * (long ? 16 : 8)));
    data.set(state.subarray(form.fieldOf.indexOf('xmm')).subarray(0, SSE_KEPT * 16), SSE - DATA);
    // The loop's call puts its return address where the program's own was.
    new DataView(data.buffer).setUint32(4 * width, form.stackOf(state).esp % 2 ** 32 + width,
        true);
    host.back(at, at + FRAME);
    host.writePhysical(at, loop.code);
    host.writePhysical(at + DATA, data);

    /** How the call under way went: at the loop's end, or what stopped it. */
    const went = { ended: false, trouble: '' };
    host.onTrap(()=>{
        went.trouble = `it calls the system at 0x${form.eip(host).toString(16)}`;
        host.stop();
    });
    own = fault=>{
        went.ended = standsAt(loop.end);
        went.trouble = went.ended ? '' : `it faults at 0x${form.eip(host).toString(16)} for 0x${
            (fault.address ?? 0).toString(16)}`;
        host.stop();
        return true;
    };
    let most = Infinity;
    /** @param {number} times */
    const call = times=>{
        form.write(host, state);
        long ? host.writeReg64('rip', BigInt(at)) : host.writeReg32('eip', at);
        host.writePhysical(at + COUNT, Uint8Array.from(word(times)));
        host.setHaltedFlag(0);
        Object.assign(went, { ended: false, trouble: '' });
        const before = host.instructionCount();
        const began = performance.now();
        while (!went.ended && went.trouble === '')
        {
            host.setStopRequested(false);
            host.runSlice(SLICE);
            if (host.instructionCount() - before > most * times + SLICE)
            {
                went.trouble = 'it does not come back';
            }
        }
        const ms = performance.now() - began;
        if (went.trouble !== '')
        {
            throw new Error(`not measured: ${name} called again: ${went.trouble}`);
        }
        return { ms, instructions: host.instructionCount() - before - 1
            - times * loop.instructions };
    };

    const pageOf = (/** @type {number} */ page)=>host.readPhysical(page, PAGE);
    const { frames } = /** @type {{ frames: number[] }} */ (record.header);
    const was = frames.map(frame=>host.readPhysical(frame * FRAME, FRAME).slice());
    const { instructions } = call(1);
    most = instructions * LOST;
    /** What a call wrote, as it was before. @type {[number, Uint8Array][]} */
    const written = [];
    frames.forEach((frame, k)=>{
        for (let page = 0; page < FRAME; page += PAGE)
        {
            const bytes = was[k].subarray(page, page + PAGE);
            Buffer.compare(bytes, pageOf(frame * FRAME + page)) !== 0
                && written.push([frame * FRAME + page, bytes.slice()]);
        }
    });
    const restore = ()=>written.forEach(([page, bytes])=>host.writePhysical(page, bytes));
    restore();
    return { crossing: crossings, instructions, pages: written.length, call, restore };
}
