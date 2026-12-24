/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a Direct3D 8 or 9 present's picture is shown, decided per present.
 *
 * Windows 7's desktop window manager shows a windowed present's back buffer
 * in the window it presents into - Present's override, else the swap chain's
 * own window, which for a device's own chain is the device's - and a hidden
 * window shows nothing; a full-screen device owns the screen. So a program
 * may make its device on a hidden helper window and show every frame through
 * a chain into its visible one, and a device's window says nothing about
 * where its pictures are seen.
 *
 * The screen holds one GPU picture a process, whole: pictures presented into
 * two shown windows take it in turn rather than each filling its own window,
 * which is said. The window the last picture shown went into is remembered:
 * what the screen shows there is that picture, not the window's own surface,
 * which GDI never drew it into (`presentedWindow`, graphics/module.js).
 *
 * @param {{ api: string, windowShown?: (window: number) => boolean,
 *     divergence?: (api: string, detail: string) => void,
 *     shownIn?: ShownIn }} deps
 *     `windowShown` whether a window and every ancestor of it is shown, false
 *     for a handle that names none; absent where nothing keeps windows (a test
 *     of a device alone), and then every present is shown. `shownIn` hears each
 *     picture shown, with its window: the seam's one record across the APIs.
 * @returns {((window: number, fullscreen: boolean, maker?: Maker) => boolean)
 *     & { last: () => ({ window: number, fullscreen: boolean } | null) }}
 */
export function createPresentWindows({ api, windowShown, divergence, shownIn }){
    const picture = createPresentedWindow(shownIn);
    /** @param {number} window @param {boolean} fullscreen @param {Maker} [maker] */
    const decide = (window, fullscreen, maker)=>{
        const into = window >>> 0;
        const shown = fullscreen || !windowShown || windowShown(into);
        if (!shown)
        {
            return false;
        }
        const last = picture.window();
        if (!fullscreen && last !== 0 && last !== into && windowShown?.(last))
        {
            divergence?.(api, 'pictures presented into two shown windows take the screen in'
                + ' turn, each whole, not each in its own window');
        }
        picture.shownIn(into, fullscreen, maker);
        return true;
    };
    return Object.assign(decide, { last: picture.read });
}

/**
 * What showed a picture - a device, a swap chain, an OpenGL context -, asked whether it is still
 * there: with it goes its picture, and the window is GDI's again.
 *
 * @typedef {{ destroyed?: any, counter?: { destroyed?: boolean } }} Maker
 * @typedef {(window: number, fullscreen: boolean, maker?: Maker) => void} ShownIn
 */

/** @param {Maker | undefined} maker  undefined for one collected */
const isGone = maker=>!maker || maker.destroyed === true || maker.counter?.destroyed === true;

/** Each maker's one reference: `deref` at every present would keep the maker for the turn, which
 * V8 notes in a table made anew. @type {WeakMap<Maker, WeakRef<Maker>>} */
const refs = new WeakMap();
/** @param {Maker} maker */
const refOf = maker=>{
    let ref = refs.get(maker);
    if (!ref)
    {
        ref = new WeakRef(maker);
        refs.set(maker, ref);
    }
    return ref;
};

/**
 * The window the last GPU picture was shown in, one record for every drawing API: what the screen
 * shows there is that picture and not what GDI has of the window. Its maker is held weakly.
 *
 * @param {ShownIn} [tell]
 */
export function createPresentedWindow(tell){
    let window = -1;
    let fullscreen = false;
    /** @type {WeakRef<Maker> | null} */
    let by = null;
    return {
        /** @type {ShownIn} */
        shownIn(hwnd, full, maker){
            window = hwnd >>> 0;
            fullscreen = full;
            by = maker ? refOf(maker) : null;
            tell?.(window, full, maker);
        },
        /** The window shows what GDI has of it again. */
        clear(){
            window = -1;
            by = null;
        },
        window: ()=>window < 0 ? 0 : window,
        /** A snapshot a reader of the desktop can keep across the next present. */
        read(){
            if (by !== null && isGone(by.deref()))
            {
                window = -1;
                by = null;
            }
            return window < 0 ? null : { window, fullscreen };
        },
    };
}
