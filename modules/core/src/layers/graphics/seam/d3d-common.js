/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the Direct3D 8 and 9 seams do the same way: the screen a device takes
 * and gives back. They were written twice, line for line; the differences
 * between the versions are the callers', not this.
 */

import { registryMode } from '../../win32/user32/display.js';

/**
 * `then` of an answer that may be a promise, at once when it is not.
 *
 * @param {unknown} value @param {(answer: any) => any} then
 */
export const andThen = (value, then)=>(typeof (/** @type {any} */ (value))?.then === 'function'
    ? /** @type {Promise<unknown>} */ (value).then(then) : then(value));

/**
 * Whether a guest routine is kept, as the seams' `traps` say: one named in
 * `traps`, or whose group is, stays a trap (the host answers it).
 *
 * @param {Set<string>} traps
 * @returns {(name: string, group: string) => boolean}
 */
export const createTrapFilter = traps=>(name, group)=>!traps.has(name) && !traps.has(group);

/**
 * The guest routines a table offers, less the trapped ones, and the group of
 * a device's own: `getters` are the names a device answers in the guest as
 * against the calls its ring carries.
 *
 * @param {Set<string>} traps
 * @param {Set<string>} getters
 */
export function createGuestSelection(traps, getters){
    const kept = createTrapFilter(traps);
    /**
     * The guest routines a table offers, less those `traps` keeps as traps: by
     * method name, or by the group a routine belongs to -- `getters`, `ring`,
     * `locks`, `levels`.
     *
     * @param {string | ((name: string) => string)} group
     * @param {Record<string, (builder: { trap: number }) => number>} guests
     * @returns {Record<string, (builder: { trap: number }) => number>}
     */
    const guestsBut = (group, guests)=>(traps.size === 0 ? guests
        : Object.fromEntries(Object.entries(guests).filter(([name])=>
            kept(name, typeof group === 'string' ? group : group(name)))));
    /** @param {string} name */
    const deviceGroup = name=>(getters.has(name) ? 'getters' : 'ring');
    return { guestsBut, deviceGroup };
}

/**
 * The rectangles a Clear names. Apart from the call: most name none, and the closure would cost
 * each of those a scope.
 *
 * @param {any} fields @param {number} rects @param {number} count
 * @returns {{ x1: number, y1: number, x2: number, y2: number }[]}
 */
export function clearRects(fields, rects, count){
    return Array.from({ length: count }, (_, index)=>fields.readStruct(rects + index * 16,
        { x1: 0, y1: 4, x2: 8, y2: 12 }));
}

/** D3DFMT_X8R8G8B8, which a 32-bit display reports. */
const DISPLAY_FORMAT = 22;

/**
 * The display's mode as GetDisplayMode answers it, and its copy in the block of the device asked
 * last, which answers it in the guest from then on (`SHADOW.MODE`): a program asks thousands of
 * times a frame. The copy goes as the mode moves, whoever moves it.
 *
 * @param {{ screen: () => { width: number, height: number }, rate: () => number,
 *     onModeSet?: (listener: () => void) => void }} deps
 */
export function createDisplayMode({ screen, rate, onModeSet }){
    /** @type {{ mode: (words: readonly number[] | null) => void } | null} */
    let told = null;
    /** What it was told. */
    const words = [0, 0, 0, DISPLAY_FORMAT];
    const forget = ()=>{
        told?.mode(null);
        told = null;
    };
    onModeSet?.(forget);
    return {
        /** @param {typeof told} shadow  the device's asked @returns {readonly number[]} */
        read(shadow){
            const { width, height } = screen();
            forget();
            words[0] = width;
            words[1] = height;
            words[2] = rate();
            told = shadow;
            told?.mode(words);
            return words;
        },
        /** A device presented, was made or reset: whose rate the display runs at may be another's. */
        rateMoved(){
            if (told !== null && rate() !== words[2])
            {
                forget();
            }
        },
    };
}

/**
 * The state a seam keeps of the screen its devices take, and the three things
 * it does with it.
 *
 * @param {{
 *     screen: () => { width: number, height: number, bitsPerPixel?: number },
 *     resolution?: (width: number, height: number, options?: any) => void,
 *     focusWindows: any,
 * }} deps
 */
export function createScreenState({ screen, resolution, focusWindows }){
    /**
     * The screen a windowed device takes, kept until it shows its first frame
     * (`showScreen`). A windowed device sets no display mode: it shows its
     * frames in its window, and here its window is the screen -- once it has
     * a frame to show. One made to convert textures or to read what the card
     * can do, on a window nobody sees, shows none and leaves the screen as it
     * was; taken at its creation, an 8 by 8 back buffer was the screen every
     * window after it was centred on.
     *
     * @type {WeakMap<any, { width: number, height: number, window: number }>}
     */
    const unshown = new WeakMap();

    /** The devices that set a display mode and have not left it. @type {WeakSet<any>} */
    const fullScreen = new WeakSet();
    /** The devices whose last Release is watched for that. @type {WeakSet<any>} */
    const releaseWatched = new WeakSet();

    /**
     * A full-screen device leaving its mode, reset to a window or released:
     * the display goes back to the registry's mode, whatever was set since
     * (Wine's test_reset and test_mode_change).
     *
     * @param {any} device
     */
    const leaveFullScreen = device=>{
        if (fullScreen.delete(device))
        {
            const mode = registryMode(screen());
            resolution?.(mode.width, mode.height);
        }
    };

    /**
     * What a created or reset device does to the screen: a fullscreen one
     * takes it now, at its mode, with its window, and gives it back when it
     * goes (`leaveFullScreen`); a windowed one takes it at its first frame.
     *
     * @param {any} device @param {any} parameters @param {number} window
     * @returns {unknown} a promise while the windows hear of it
     */
    const takeScreen = (device, parameters, window)=>{
        const width = parameters.backBufferWidth >>> 0;
        const height = parameters.backBufferHeight >>> 0;
        const how = windowsOf.get(device);
        const found = screen();
        const mode = !parameters.windowed && (found.width !== width || found.height !== height)
            ? { bitsPerPixel: found.bitsPerPixel ?? 32 } : null;
        if (!parameters.windowed)
        {
            // The mode first, which the windows placed in it then hear.
            resolution?.(width, height);
        }
        const taken = focusWindows && how ? focusWindows.take(device, { ...how, window,
            fullscreen: !parameters.windowed, width, height, created: !how.taken, mode,
            reapply: ()=>{
                const shown = screen();
                if (shown.width === width && shown.height === height)
                {
                    return null;
                }
                resolution?.(width, height);
                return { bitsPerPixel: shown.bitsPerPixel ?? 32 };
            } }) : 0;
        if (how)
        {
            how.taken = true;
        }
        if (parameters.windowed)
        {
            leaveFullScreen(device);
            unshown.set(device, { width, height, window });
            return taken;
        }
        fullScreen.add(device);
        if (!releaseWatched.has(device))
        {
            releaseWatched.add(device);
            const release = device.release;
            device.release = ()=>{
                const left = release.call(device);
                if (left === 0)
                {
                    leaveFullScreen(device);
                    focusWindows?.release(device);
                }
                return left;
            };
        }
        unshown.delete(device);
        // D3DCREATE_NOWINDOWCHANGES leaves the window's size to the program.
        return andThen(taken, ()=>{
            resolution?.(width, height, { window: how?.noWindowChanges ? 0 : window,
                fullscreen: true });
            return 0;
        });
    };

    /**
     * The windows a device was created with, for its focus window's hook
     * (`focus.js`): the focus window, whether the program keeps its windows
     * itself, and whether the device is never lost.
     *
     * @type {WeakMap<any, { focus: number, noWindowChanges: boolean, extended: boolean,
     *     taken?: boolean }>}
     */
    const windowsOf = new WeakMap();

    /**
     * A windowed device's first frame: its window is the screen from now on.
     *
     * @param {any} device
     */
    const showScreen = device=>{
        const pending = device ? unshown.get(device) : undefined;
        if (pending)
        {
            unshown.delete(device);
            resolution?.(pending.width, pending.height,
                { window: pending.window, fullscreen: false });
        }
    };

    return { fullScreen, windowsOf, leaveFullScreen, takeScreen, showScreen };
}
