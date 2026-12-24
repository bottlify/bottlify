/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program draws with GDI on a render target it has a context of: counted, and changing
 * nothing. GetDC reads the target back off the GPU first, which only a call that depends on the
 * pixels under it needs; these figures say how many programs make such a call, and which.
 */

/** Calls that say how to draw and touch no pixel. */
const STATE = new Set(['bind', 'moveToEx', 'setTextAlign', 'setClipRect', 'setClipRegion',
    'setBrushOrgEx', 'nearestColor']);
const ETO_OPAQUE = 2;
const SRCCOPY = 0x00cc0020;
/** Which argument of a call is its raster operation. @type {Record<string, number>} */
const RASTER_OPERATION = { bitBlt: 8, stretchBlt: 10, patBlt: 5 };

/** @typedef {{ left: number, top: number, right: number, bottom: number }} Box */

/** Whether a raster operation's answer depends on the destination. @param {number} rop */
const readsUnder = rop=>{
    const table = (rop >>> 16) & 0xff;
    return ((table ^ (table >>> 1)) & 0x55) !== 0;
};

/** @param {number} x @param {number} y @param {number} width @param {number} height @returns {Box} */
const boxOf = (x, y, width, height)=>({ left: Math.min(x, x + width), top: Math.min(y, y + height),
    right: Math.max(x, x + width), bottom: Math.max(y, y + height) });

/**
 * One drawing call: what it is, whether it needs what lies under it, and the box it writes
 * where that is known.
 *
 * @param {string} name  the drawing interface's @param {any[]} args
 * @param {(text: string) => { cx: number, cy: number }} extentOf
 * @returns {{ what: string, needs: boolean, box: Box | null }}
 */
function described(name, args, extentOf){
    if (name === 'textOutA' || name === 'extTextOutA')
    {
        const [, x, y] = args;
        const [flags, rect, text] = name === 'textOutA' ? [0, null, args[3]] : args.slice(3, 6);
        if (rect && (flags & ETO_OPAQUE) !== 0)
        {
            return { what: 'text in a filled box', needs: false, box: rect };
        }
        const { cx, cy } = extentOf(text);
        return { what: 'text', needs: true, box: boxOf(x, y, cx, cy) };
    }
    if (name === 'fillRect')
    {
        return { what: name, needs: false, box: args[1] };
    }
    if (name === 'setDIBitsToDevice' || name === 'stretchDIBits')
    {
        const { xDest, yDest, destWidth, destHeight, width, height, rop } = args[1];
        const needs = readsUnder(rop ?? SRCCOPY);
        const [w, h] = [destWidth ?? width, destHeight ?? height];
        return { what: name, needs, box: w === undefined || h === undefined ? null
            : boxOf(xDest, yDest, w, h) };
    }
    const operation = RASTER_OPERATION[name];
    if (operation !== undefined)
    {
        return { what: name, needs: readsUnder(args[operation]),
            box: boxOf(args[1], args[2], args[3], args[4]) };
    }
    // Lines, shapes, blends, reads: said to need them, so that nothing unknown is called free.
    return { what: name, needs: true, box: null };
}

/** @param {Box} inner @param {Box} outer */
const within = (inner, outer)=>inner.left >= outer.left && inner.top >= outer.top
    && inner.right <= outer.right && inner.bottom <= outer.bottom;

export function createTargetDraws(){
    const figures = {
        /** Contexts of render targets, and those of them drawn on without need of the pixels. */
        contexts: 0, untouched: 0, spared: 0,
        /** The first call of each context that needed them. @type {Record<string, number>} */
        firstNeeds: {},
        /** @type {Record<string, number>} */
        covered: {},
        /** @type {Record<string, number>} */
        needs: {},
        /** What goes up at ReleaseDC, and what of it was written by calls whose box is known. */
        surfaceBytes: 0, writtenBytes: 0,
        /** Writing calls whose box is not known: with any, `writtenBytes` is too low. */
        boxless: 0,
    };
    /** @param {Record<string, number>} counts @param {string} what */
    const count = (counts, what)=>{
        counts[what] = (counts[what] ?? 0) + 1;
    };
    return {
        figures: ()=>(figures.contexts > 0 ? figures : null),

        /**
         * A context of a render target, watched until `ended`.
         *
         * @param {{ width: number, height: number, bitCount: number, pitch: number }} surface
         * @param {(text: string) => { cx: number, cy: number }} extentOf
         */
        watched(surface, extentOf){
            figures.contexts++;
            let calls = 0;
            let needed = false;
            let written = 0;
            /** @type {Box[]} */
            const filled = [];
            /** @param {string} what */
            const need = what=>{
                calls++;
                count(figures.needs, what);
                if (!needed)
                {
                    needed = true;
                    count(figures.firstNeeds, what);
                }
            };
            /** @param {string} name @param {any[]} args */
            const note = (name, args)=>{
                const { what, needs, box: asked } = described(name, args, extentOf);
                const box = asked && { left: Math.max(asked.left, 0), top: Math.max(asked.top, 0),
                    right: Math.min(asked.right, surface.width),
                    bottom: Math.min(asked.bottom, surface.height) };
                const free = !needs || (box !== null && filled.some(one=>within(box, one)));
                if (free)
                {
                    calls++;
                    count(figures.covered, needs ? `${what} over what was filled` : what);
                }
                else
                {
                    need(what);
                }
                if (!needs && box)
                {
                    filled.push(box);
                }
                if (box)
                {
                    written += Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top)
                        * surface.bitCount / 8;
                }
                else if (!name.startsWith('get'))
                {
                    figures.boxless++;
                }
            };
            return {
                /** Its pixels read by a call drawing elsewhere. */
                copiedOut: ()=>need('a copy out of it'),
                /** The drawing interface, each call on it noted. @param {any} interfaces */
                around: interfaces=>new Proxy(interfaces, {
                    get: (target, name)=>{
                        const call = target[name];
                        return typeof call !== 'function' || STATE.has(String(name)) ? call
                            : (/** @type {any[]} */ ...args)=>{
                                note(String(name), args);
                                return call.apply(target, args);
                            };
                    },
                }),
                ended(){
                    figures.untouched += calls === 0 ? 1 : 0;
                    figures.spared += calls > 0 && !needed ? 1 : 0;
                    const bytes = surface.pitch * surface.height;
                    figures.surfaceBytes += bytes;
                    figures.writtenBytes += Math.min(bytes, written);
                },
            };
        },
    };
}
