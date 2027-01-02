/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { loadGuestCode } from '../../system/guest-code.js';
import { apiCode, DRAWING_LIBRARIES } from './api-code.js';
import { buffersHeldLine, reportedBufferTotals } from './buffer-totals.js';
import { createShares } from './internal/sharing.js';
import { describeHeld, trackDevice } from './webgpu/ledger.js';
import { deviceLoss, lossOf } from './webgpu/loss.js';
import { blockTexturesOn, gpuFacts } from './webgpu/features.js';
import { markWorkerFrame, publishFigures } from './figures.js';
import { ringTrace } from './d3d8/ring-trace.js';
import { noIndexReads } from './d3d8/drawn.js';
import { bufferRulesPlay } from './seam/buffer-rules.js';
import { readRings, ringReads } from './remote/ring-reads.js';
import { ringPlay } from './seam/ring-tally.js';
import { lendPlay } from './remote/lend-tally.js';
import { cardCaps } from './seam/adapter.js';
import { videoCard } from '../win32/devices.js';
import { drawnInRust } from './remote/apis.js';
import { connectGraphicsWorker } from './remote/connect.js';
import { createGraphicsLibraries } from './seam/exports.js';
import { createPresentedWindow } from './seam/present-window.js';
import { createPresenter, expandRow } from './webgpu/internal/presenter.js';
import { createGdiDrawing } from './gdi/drawing.js';
import { putBytes } from './internal/guest-span.js';
import { createFontEngine } from './gdi/fonts.js';
import {
    dibPitch, intersectRect, isEmptyRect, surfaceForDdb,
} from './gdi/surface.js';
import { rowsAt, stillLies, surfaceAt } from './gdi/rows.js';
import { textExtent } from './gdi/glyphs.js';
import { createScreen } from './gdi/screen.js';
import { GRAPHICS_CHOICES, graphicsChoice } from './choice.js';

/**
 * A window as the window manager lists it: enough to know where it is on
 * the screen, whether it is seen, and whether it is a top-level window or
 * inside one.
 *
 * @typedef {Object} ListedWindow
 * @property {string} hwnd
 * @property {import('./gdi/contract.js').Rect} rect     The whole window, on the screen.
 * @property {import('./gdi/contract.js').Rect} client   Its client area, on the screen.
 * @property {boolean} visible
 * @property {boolean} [child]   Placed inside its parent rather than owned by it.
 * @property {string | null} parent
 */

/** @param {import('./gdi/contract.js').Rect} a @param {import('./gdi/contract.js').Rect} b */
const sameRect = (a, b)=>a.left === b.left && a.top === b.top && a.right === b.right
    && a.bottom === b.bottom;

/**
 * What is left of a rectangle once another is taken out of it: up to four
 * pieces, the strips above and below the hole and the ones beside it.
 *
 * @param {import('./gdi/contract.js').Rect} rect
 * @param {import('./gdi/contract.js').Rect} hole
 * @returns {import('./gdi/contract.js').Rect[]}
 */
const subtractRect = (rect, hole)=>{
    const cut = intersectRect(rect, hole);
    if (isEmptyRect(cut))
    {
        return [rect];
    }
    return [
        { left: rect.left, top: rect.top, right: rect.right, bottom: cut.top },
        { left: rect.left, top: cut.bottom, right: rect.right, bottom: rect.bottom },
        { left: rect.left, top: cut.top, right: cut.left, bottom: cut.bottom },
        { left: cut.right, top: cut.top, right: rect.right, bottom: cut.bottom },
    ].filter(piece=>!isEmptyRect(piece));
};

/**
 * The windows as a tree: whether each is shown, it and every window it is
 * inside, and the top-level window it is in; the shown top-level windows,
 * bottom to top. Made once of a list that no one can change: the window
 * manager hands out one until a window does, and each present asks.
 *
 * @param {ListedWindow[]} windows
 */
function windowTree(windows){
    const known = trees.get(windows);
    if (known)
    {
        return known;
    }
    const tree = treeOf(windows);
    if (Object.isFrozen(windows))
    {
        trees.set(windows, tree);
    }
    return tree;
}
/** @type {WeakMap<ListedWindow[], ReturnType<typeof treeOf>>} */
const trees = new WeakMap();
/** @param {ListedWindow[]} windows */
function treeOf(windows){
    const byHandle = new Map(windows.map(window=>[window.hwnd, window]));
    /** @param {ListedWindow} window @returns {ListedWindow | null} the one it is inside */
    const parentOf = window=>(window.child && window.parent
        ? byHandle.get(window.parent) ?? null : null);
    /** @param {ListedWindow} window */
    const shown = window=>{
        for (let at = /** @type {ListedWindow | null} */ (window); at; at = parentOf(at))
        {
            if (!at.visible)
            {
                return false;
            }
        }
        return true;
    };
    /** @param {ListedWindow} window */
    const topLevelOf = window=>{
        let at = window;
        for (let up = parentOf(at); up; up = parentOf(at))
        {
            at = up;
        }
        return at;
    };
    const topLevels = windows.filter(window=>!window.child && shown(window));
    return { byHandle, shown, topLevelOf, topLevels };
}

/**
 * Whether a window is listed and shown, it and every window it is inside: a
 * picture whose window is hidden holds no place on the screen, as under the
 * desktop window manager, and the desktop is shown instead - the message box
 * a program puts up before its device's window ever shows.
 *
 * @param {ListedWindow[]} windows
 * @param {number} handle
 */
export function windowShown(windows, handle){
    const tree = windowTree(windows);
    const window = tree.byHandle.get(`0x${(handle >>> 0).toString(16)}`);
    return Boolean(window && tree.shown(window));
}

/**
 * Whether a window is shown and no shown top-level window over its own
 * reaches into its client area on the screen (a minimised one lies off it):
 * what is seen there is then that window's client area and nothing else, so
 * a device's frame presented into it is the picture - full screen or a
 * window smaller than the screen alike.
 *
 * @param {ListedWindow[]} windows  bottom to top
 * @param {number} handle
 * @param {{ width: number, height: number }} screen
 */
export function clientUncovered(windows, handle, screen){
    const tree = windowTree(windows);
    const window = tree.byHandle.get(`0x${(handle >>> 0).toString(16)}`);
    if (!window || !tree.shown(window))
    {
        return false;
    }
    const { client } = window;
    const left = Math.max(client.left, 0);
    const top = Math.max(client.top, 0);
    const right = Math.min(client.right, screen.width);
    const bottom = Math.min(client.bottom, screen.height);
    const above = tree.topLevels.slice(tree.topLevels.indexOf(tree.topLevelOf(window)) + 1);
    return !above.some(({ rect })=>rect.right > left && rect.bottom > top && rect.left < right
        && rect.top < bottom);
}

/**
 * What the screen shows for a window a device presents into (a DXGI swap
 * chain, a Direct3D 8 or 9 device or chain), which is shown in place of what
 * GDI drew there: `frame`, the device's last frame
 * as it is, while the window is shown and nothing over it reaches its client
 * area; `veil`, the frame with the windows over it laid over it, while it has
 * the screen (full screen, or a window whose client area is the screen); else
 * `desktop`, composed. The ceiling: the desktop around a smaller window is not
 * shown, and a window over a smaller one shows its own surface under it.
 *
 * @param {ListedWindow[]} windows  bottom to top
 * @param {{ window: number, fullscreen: boolean }} into
 * @param {{ width: number, height: number }} screen
 * @returns {'frame' | 'veil' | 'desktop'}
 */
export function swapChainShows(windows, into, screen){
    const tree = windowTree(windows);
    const window = tree.byHandle.get(`0x${(into.window >>> 0).toString(16)}`);
    if (!window || !tree.shown(window))
    {
        return 'desktop';
    }
    if (clientUncovered(windows, into.window, screen))
    {
        return 'frame';
    }
    const { client } = window;
    const screenHeld = into.fullscreen || (client.left <= 0 && client.top <= 0
        && client.right >= screen.width && client.bottom >= screen.height);
    return screenHeld ? 'veil' : 'desktop';
}

/**
 * Where the shown top-level windows over a window lie on the screen, bottom
 * to top: what a picture that has the screen to itself is to show over it.
 * None for a window not listed.
 *
 * @param {ListedWindow[]} windows  bottom to top
 * @param {number} handle
 * @param {import('./gdi/contract.js').Rect} screen
 * @returns {import('./gdi/contract.js').Rect[]}
 */
export function windowsAbove(windows, handle, screen){
    const tree = windowTree(windows);
    const window = tree.byHandle.get(`0x${(handle >>> 0).toString(16)}`);
    const at = window ? tree.topLevels.indexOf(tree.topLevelOf(window)) : -1;
    return at < 0 ? [] : tree.topLevels.slice(at + 1)
        .map(({ rect })=>intersectRect(rect, screen)).filter(rect=>!isEmptyRect(rect));
}

/**
 * The top-level window a primary surface belongs to: the cooperative
 * window's, else the topmost shown one; null when the program shows none.
 *
 * A hidden window has no place on the screen to hold the picture, and in
 * exclusive mode a flip shows whatever the cooperative window's state: a
 * launcher that names its own dialog, hides it and runs the game in a
 * window of its own owns the picture through that window. Counting from
 * the hidden one put every shown window over the picture.
 *
 * @param {ListedWindow[]} windows
 * @param {number} owner  The cooperative window, or zero for the topmost.
 * @returns {ListedWindow | null}
 */
export function primaryOwner(windows, owner){
    const { byHandle, topLevelOf, topLevels } = windowTree(windows);
    const named = byHandle.get(`0x${(owner >>> 0).toString(16)}`);
    const namedTop = named ? topLevelOf(named) : null;
    return namedTop && topLevels.includes(namedTop) ? namedTop : topLevels.at(-1) ?? null;
}

/**
 * Where a primary surface's pixels show on the screen: its window's client
 * area -- or the whole screen in exclusive mode -- less every shown
 * top-level window above that window in z-order. Null when the program has
 * no window to own the picture, which leaves the primary shown as it is.
 *
 * The list is in the order the window manager paints: top-level windows
 * from the bottom up. A window inside another is inside its area and is
 * not counted as over it, which is what a primary without a clipper sees --
 * except in exclusive mode, where GDI paints the screen itself and a
 * control inside the program's window is drawn over the picture.
 *
 * @param {ListedWindow[]} windows
 * @param {number} owner      The cooperative window, or zero for the topmost.
 * @param {boolean} exclusive
 * @param {import('./gdi/contract.js').Rect} screen
 * @returns {import('./gdi/contract.js').Rect[] | null}
 */
export function uncoveredRegion(windows, owner, exclusive, screen){
    const owning = primaryOwner(windows, owner);
    if (!owning)
    {
        return null;
    }
    const { shown, topLevelOf, topLevels } = windowTree(windows);
    const base = intersectRect(exclusive ? screen : owning.client, screen);
    if (isEmptyRect(base))
    {
        return [];
    }
    let region = [base];
    for (const above of topLevels.slice(topLevels.indexOf(owning) + 1))
    {
        region = region.flatMap(piece=>subtractRect(piece, above.rect));
    }
    if (exclusive)
    {
        // In exclusive mode GDI paints straight onto the screen the primary
        // is: a control inside the program's own window -- the edit box a
        // name is typed into -- shows over the picture, not under it.
        for (const inside of windows.filter(window=>window.child && shown(window)
            && window !== owning && topLevelOf(window) === owning))
        {
            region = region.flatMap(piece=>subtractRect(piece, inside.rect));
        }
    }
    return region;
}

/**
 * graphics - every drawing API a program might have been written against, over
 * one backend.
 *
 * The shape of this module follows from a fact about the work rather than a
 * preference: DirectDraw, Direct3D and OpenGL are separate APIs a program picks
 * between, and each is large. So each lives in its own directory, and this file
 * is only the place they are handed what they share -- the backend, the address
 * space, and the way a guest call reaches us. Nothing here implements anything.
 *
 * The backend is not created until someone asks for it. Building the module
 * graph must stay cheap and must not require a GPU: a build that never draws --
 * a console program, a test, an inspection of the configuration -- should not
 * pay for a device, and on a machine with no WebGPU at all it must still come
 * up rather than fail at assembly time.
 */

/** What a pool says when nothing here can measure it. */
const NOT_MEASURED = 'not measured';
/** What stands for the graphics worker's device until it says with its first frame. */
const NOT_SAID_YET = 'not measured: the graphics worker has presented no frame yet';
const SCRATCH = Symbol('graphics scratch');

/**
 * The bytes of records a device's command ring holds before it is played
 * between turns (`drainRings`): a frame's draws reach the graphics worker in
 * parts as the program makes them.
 */
const RING_DRAIN_BYTES = 16 << 10;

/**
 * The graphics worker's calls of the run's keeper that were slow to be answered.
 * @param {{ late: number, long: number, longMs: number, longest: { ms: number, of: string } }
 *     | null | undefined} calls
 */
const slowCallsLine = calls=>(calls
    ? `${calls.long} of a second and more, ${calls.longMs.toFixed(0)} ms, the longest ${
        calls.longest.ms.toFixed(0)} ms (${calls.longest.of || 'none'}), ${calls.late} given up`
    : NOT_SAID_YET);

/**
 * What OpenGL's levels hold beside the device's copy (`gpu.js` heldTexels), flat for a report.
 *
 * @param {Record<string, number> | null | undefined} held
 */
const levelsLine = held=>{
    if (!held)
    {
        return null;
    }
    const mib = (/** @type {number} */ bytes)=>`${(bytes / (1 << 20)).toFixed(2)} MiB`;
    return `${held.textures} textures; texels of ${held.undrawn} never drawn `
        + `${mib(held.undrawnBytes)}, past the device's levels ${mib(held.pastChainBytes)}, kept `
        + `${mib(held.keptBytes)}; blocks ${mib(held.blockBytes)}, of the never drawn `
        + `${mib(held.undrawnBlockBytes)}; ${held.cachedLevels} levels in the cache`;
};

/** Counts by what was counted, on a line. @param {Record<string, number>} of */
const counts = of=>Object.entries(of).map(([why, count])=>`${why}:${count}`).join(',');

/**
 * What a program asked for that the core of Direct3D 10 and 11 has not, for a report, which keeps
 * no null: that nothing was is said too. Null where the program has no such device.
 *
 * @param {any} direct3d10  the seam's diagnostics of it
 */
const lacksLine = direct3d10=>{
    const lacks = direct3d10?.renderer?.lacks;
    return !direct3d10 ? null : lacks ? lacks.join(' | ') || 'nothing'
        : 'not said: the worker has not answered';
};

/**
 * Direct3D 10's rings as one line a report prints: how often and how long
 * each was played on the host's way in, and why buffer maps reached the host.
 *
 * @param {any} direct3d10 @returns {string | null}
 */
const ringLine = direct3d10=>{
    if (!direct3d10)
    {
        return null;
    }
    const rings = (direct3d10.rings ?? []).map((/** @type {any} */ ring)=>`syncs ${ring.syncs}`
        + ` ${ring.syncMs}ms maps ${counts(ring.maps)} its lock ${counts(ring.left)}`);
    const unattached = Object.entries(direct3d10.unattachedMaps ?? {})
        .map(([usage, count])=>`usage${usage}:${count}`).join(',');
    return `${rings.join('; ') || 'no ring'}${unattached ? `; unattached ${unattached}` : ''}`;
};

/**
 * What this layer holds of the tab's memory, by zone (`memory-zones.js`): of the heaps, what is
 * not measured yet; and the devices' buffers and textures as their ledgers count them, a zone of
 * their own: a GPU process holds them, not the tab, unless the device is one in JavaScript.
 *
 * @param {{ held: Float64Array } | null} own  this thread's device's ledger, null with none
 * @param {any} worker  the graphics worker's diagnostics, null with none: its device's bytes come
 *     with each frame it presents, and until the first the sum would lack them unseen
 */
export const bytesHeldOf = (own, worker)=>{
    const there = worker?.deviceBytes ?? null;
    /** @param {0 | 1} at  in a ledger's `held` @param {'buffers' | 'textures'} kind */
    const bytesOf = (at, kind)=>(worker && !there ? NOT_SAID_YET
        : !own && !there ? NOT_MEASURED : (own?.held[at] ?? 0) + (there?.[kind].bytes ?? 0));
    return {
        heaps: {
            engine: NOT_MEASURED,
            worker: NOT_MEASURED,
        },
        device: { buffers: bytesOf(0, 'buffers'), textures: bytesOf(1, 'textures') },
    };
};

/**
 * The owner GDI's device ramp is set under. One for every machine, because
 * the ramp is the display's rather than a process's: the next process on the
 * same canvas replaces it rather than stacking another on top.
 */
const DISPLAY_RAMP = 'display';

/**
 * Host memory a machine's graphics keep - a blit's rooms, a level decoded on
 * its way up, a staging mirror between calls, a Direct3D 10 resource's bytes
 * for its life - held in the run's cache (`cache/scratch.js`). Made out here,
 * so that what it is handed to (a presenter whose reactions the run's GPU
 * device holds) holds the cache and nothing else of the machine.
 *
 * @param {any} cache
 * @returns {{ scratch: (name: string) => import('../cache/scratch.js').Scratch,
 *     hold: (name: string, length: number, whole?: boolean, least?: number) =>
 *         import('../cache/scratch.js').Held }}
 */
const roomsOf = cache=>({ scratch: name=>cache.scratch(name),
    hold: (name, length, whole, least)=>cache.hold(name, length, whole, least) });

/** The graphics layer's module for one graph; see `bringLayers`. */
export function createGraphicsModule(){
    /**
     * The desktop's presents at a paint, those kept back (`presentDesktop`),
     * and the window, client area and screen the last was judged by.
     *
     * @type {{ presented: number, keptBack: number, window: number,
     *     client: import('./gdi/contract.js').Rect | null,
     *     screen: { width: number, height: number } | null }}
     */
    const desktops = { presented: 0, keptBack: 0, window: 0, client: null, screen: null };
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`bringLayers`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * The module contract puts both on the module rather than on the api, so
     * something outside a `create()` call has to be able to see in. That is
     * the only reason this exists, and it holds a reference rather than the
     * state itself -- the backend, the factories, the published interfaces
     * and the run's presenter belong to the closure `create()` returns, so a
     * second instance in one realm cannot take the first one's GPU. Disposing
     * marks the instance closed, so a call still in flight when the machine
     * went away is answered the way a build with no graphics layer at all
     * answers it -- the stub's refusal -- rather than dereferencing what is
     * gone.
     *
     * @type {any}
     */
    let current = null;

    return {
        name: 'graphics',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ ([
            'win32', 'bridge', 'memory', 'media', 'cache', 'log', 'kernel',
        ]),

        /**
         * @param {any} config
         * @param {import('../../system/contract.js').ScopedModuleHost} host
         * @returns {Promise<any>}
         */
        async create(config, host){
            readRings(config?.ringReads);
            // The bottle's own graphics API, when it names one: its roots and
            // libraries alone are built. Refused before anything else if unknown.
            const choice = graphicsChoice(config?.choice);
            const stack = choice ? GRAPHICS_CHOICES[choice] : null;
            // The card the machine is shown with, one for every API and for win32's own answers.
            const card = videoCard(config?.card);
            const memory = host.requireApi('memory');
            const kernel = host.requireApi('kernel');
            const win32 = host.requireApi('win32');
            const bridge = host.requireApi('bridge');
            const log = /** @type {any} */ (host.requireApi('log'));
            // What the graphics worker keeps of a program's textures while no
            // draw needs them: the run's cache, which lets idle bodies go to the
            // disk, rather than the worker's own heap.
            const cache = /** @type {any} */ (host.requireApi('cache'));
            const { scratch: scratches, hold: holds } = roomsOf(cache);
            /**
             * Everything this instance owns, and whether it is still open.
             *
             * The calls an api hands out close over this object rather than over
             * module-level bindings, because `create()` may run more than once in
             * one realm -- a process replacement does, and the plan for more than
             * one machine in a worker needs two at once -- so each run keeps its
             * own backend. The presenter is in the state too, but its lifetime is
             * the run's: a given one is attached, never disposed here.
             *
             * @type {{ backend: any, factories: any, created: string[], seam: any,
             *     indexReads: import('./d3d8/drawn.js').IndexReads,
             *     presenter: any, presenterGiven: boolean, shown: any, disposed: boolean,
             *     gammaOwners: Set<any>, remote: any, glHere: any, ringNames: any, drawTable: any,
             *     playedHere: { close: () => void }[],
             *     blockCompression: any,
             *     bring: (library: string) => Promise<void> | null,
             *     leaveLoss: (() => void) | null, texelOwners: { close: () => any }[],
             *     ledger: ReturnType<typeof trackDevice> | null }}
             */
            const state = {
                /** The index ranges looked up for Direct3D 8 and 9 draws. */
                indexReads: noIndexReads(),
                remote: null,
                bring: ()=>null,
                blockCompression: null,
                backend: null,
                factories: null,
                created: [],
                seam: null,
                presenter: null,
                presenterGiven: false,
                shown: null,
                disposed: false,
                ringNames: null,
                drawTable: null,
                gammaOwners: new Set(),
                leaveLoss: null,
                ledger: null,
                texelOwners: [],
                glHere: null,
                playedHere: [],
            };

            /**
             * The display's gamma ramp, which is the run presenter's: whichever
             * ramp was set last is shown through. The owners this machine set one
             * for are kept, so that its devices' ramps go with it -- a presenter
             * the caller handed in outlives the process.
             *
             * @type {import('./webgpu/internal/presenter.js').DisplayGamma}
             */
            const displayGamma = {
                set(owner, ramp){
                    if (ramp)
                    {
                        state.gammaOwners.add(owner);
                    }
                    else
                    {
                        state.gammaOwners.delete(owner);
                    }
                    state.presenter?.setGammaRamp?.(owner, ramp);
                },
                applies: ()=>state.presenter?.appliesGamma?.() === true,
            };

            /**
             * The GPU, when there is one.
             *
             * Injected rather than discovered, for the same reason the filesystem's
             * stores are: this layer should be testable without a browser, and what
             * device to draw on is the assembling caller's decision, not ours.
             *
             * `draw: false` sets it aside: every API keeps the state a program
             * sets and answers what it asks, as in a build without one, and
             * nothing reaches a GPU or the processor's raster -- a run that
             * measures the program and the layers, not the drawing.
             */
            const drawing = config?.draw !== false;
            const device = drawing ? config?.device ?? null : null;
            /**
             * The run's diagnostic knobs (`dumpDraws`, `dumpEvery`, `maxDraws`, ...): on the
             * device handle, or, in a process in a worker of its own, which has none, as
             * the run handed them (`config.knobs`).
             */
            const knobs = drawing ? device ?? config?.knobs ?? null : null;

            // DXT art stays blocks on the GPU, a quarter of its texels' bytes, unless the
            // configuration says not to (decisions.md A327), where the device that draws
            // grants it (`blockTexturesOn`).
            const askedBlocks = config?.compressedTextures !== false;
            const ownFeatures = device?.device ? device.device.features ?? new Set() : null;
            // The GPU that draws, wherever that is, as every process is told of it; null
            // where nothing draws.
            /** @type {import('./webgpu/features.js').GpuFacts & { profile?: string } | null} */
            const gpu = config?.gpu ?? (device?.device
                ? { ...device.adapter, ...gpuFacts(device.adapter, device.device) } : null);
            const gpuHas = (/** @type {string} */ feature)=>gpu?.features.includes(feature);

            /**
             * The GPU going away. WebGPU settles `device.lost` once, for good; the
             * Direct3D 8 and 9 devices made on it are then lost the way a lost
             * display loses them, and one made afterwards starts lost. Nothing
             * here recovers: a Reset still answers D3DERR_DEVICELOST, because
             * there is no second GPU device to rebuild on. A device the host
             * destroyed is the run ending, not the GPU failing under the program.
             */
            const { lose, watch: onDeviceLost } = deviceLoss();
            const watchDevice = ()=>{
                state.ledger = trackDevice(device.device);
                state.leaveLoss = lossOf(device.device).watch(lose);
            };
            if (device?.device)
            {
                watchDevice();
                await apiCode.load('webgpu');
            }
            /**
             * Has this thread's own GPU device made: a run whose graphics worker draws and
             * shows has none until a program asks for what is drawn here. Null, it is there.
             *
             * @returns {Promise<void> | null}
             */
            const openDevice = ()=>{
                if (device?.device)
                {
                    return null;
                }
                return Promise.all([device?.openDevice?.(),
                    apiCode.load('webgpu')]).then(([made])=>{
                    if (!made)
                    {
                        throw new Error('no GPU device is to be had on this thread');
                    }
                    // Two asked at once are given the one.
                    if (!device.device)
                    {
                        device.device = made;
                        device.queue = made.queue;
                        watchDevice();
                    }
                });
            };

            /**
             * A presenting call queued a frame: what it waits on before it
             * answers, or null. The count is the run presenter's, since every
             * machine's frames go onto the one queue.
             *
             * @type {import('./webgpu/internal/latency.js').FrameQueued}
             */
            const frameQueued = submitted=>state.shown?.queued(submitted) ?? null;
            /** The same by calls, for the devices that replay a frame themselves.
             * @type {import('./webgpu/internal/latency.js').FrameBound} */
            const frames = {
                recorded: ()=>state.shown?.frames.recorded() ?? 0,
                submitted: ticket=>state.shown?.frames.submitted(ticket),
                dropped: ticket=>state.shown?.frames.dropped(ticket),
                held: ()=>state.shown?.frames.held() ?? null,
            };

            /**
             * The graphics worker, when the assembling caller made one: the
             * Direct3D 8 and 9 devices draw there, on a GPU device of its own,
             * and this thread keeps only their state (`remote/`). Its frames
             * come back to be shown as this thread's own are, and its GPU
             * going away is this one's as far as those devices are concerned.
             *
             * A process in a worker of its own has no GPU and shows nothing: it
             * is handed only a way in to the run's graphics worker
             * (`config.worker`), and the frames its devices present go to the
             * thread that shows the run's.
             */
            const workerEnd = drawing ? device?.worker ?? config?.worker ?? null : null;
            // With no thread of its own to read them, a ring is the engine's alone, and no longer.
            drawing && !workerEnd && readRings('copy');
            const remote = workerEnd
                ? connectGraphicsWorker({
                    worker: workerEnd,
                    // The run's link to it, where this thread is the run's: its frames
                    // read back come on it.
                    link: device?.link ?? config?.clientLink ?? null,
                    device: device?.device,
                    // Shown on the graphics thread, no frame comes back.
                    presentTo: /** @type {any} */ (device)?.shows ? undefined : device?.presentTo,
                    uploadLayer: config?.presenter?.uploadLayer,
                    framePlayed: config?.framePlayed,
                    guest: memory.port(config?.pointerSize === 8 ? 8 : 4),
                    pointerSize: config?.pointerSize === 8 ? 8 : 4,
                    // Where the memory is shared the worker writes what it reads
                    // back in place, and says only where.
                    sharedMemory: ()=>memory.shared() ?? null,
                    framesAt: ()=>memory.framesAt(),
                    frameCount: ()=>memory.frameCount(),
                    ramStart: ()=>memory.ramStart(),
                    ramInRun: ()=>memory.ramInRun(),
                    run: config?.run,
                    arrivals: config?.arrivals,
                    memoryGrown: listener=>memory.onGrow(listener),
                    adoptMemory: (address, length)=>memory.adopt(address, length),
                    openWrite: (address, length, stop)=>memory.openWrite(address, length, stop),
                    // Pages an OpenGL root lends where they lie, held from the
                    // program's writes until the worker has read them.
                    holdPages: (/** @type {number} */ address, /** @type {number} */ length,
                        /** @type {any} */ reader, /** @type {boolean | undefined} */ anyway,
                        /** @type {boolean | undefined} */ short)=>
                        memory.holdPages(address, length, reader, anyway, short) ?? null,
                    touches: config?.givenLocks === false ? undefined
                        : { followed: what=>(kernel.onSliceHere(bridge.callerThread())
                            ? memory.followed(what) : null),
                        untilTouched: (address, length, come)=>
                            memory.untilTouched(address, length, come) },
                    // Whoever waits for the worker lets the program's frames go meanwhile,
                    // but those it is to read: it may be waiting for one to go itself.
                    outsideFrames: wait=>memory.outsideFrames(wait),
                    keepFrames: (address, length)=>memory.keepFrames(address, length),
                    keepRead: (address, length, reader, lend, kind)=>
                        memory.keepRead(address, length, reader, lend, kind),
                    // The bound the run's presenter holds a device here to, for
                    // the devices that draw there.
                    maxFrameLatency: config?.maxFrameLatency,
                    ringBytes: config?.ringBytes,
                    countsInGuest: config?.countsInGuest,
                    // The process its frames are told apart by on the screen.
                    source: typeof config?.processId === 'number' ? config.processId : undefined,
                    divergence: config?.divergence,
                    lost: lose,
                    failed: message=>config?.divergence?.('graphics',
                        `the graphics worker stopped playing a device's calls: ${message}`,
                        'loss'),
                })
                : null;
            state.remote = remote;
            if (remote)
            {
                win32.whenHeapFull(()=>remote.takeBack());
            }
            const workerLink = remote ? (device?.link ?? config?.clientLink)?.link ?? null : null;
            /** The APIs the worker has, or is loading, what plays them. @type {Set<string>} */
            const inWorker = new Set();
            /**
             * The parts brought for this process: the thread may have one already for a
             * process of the other width, without this one's guest code.
             *
             * @type {Set<string>}
             */
            const here = new Set();
            /** Whether this thread's device draws, with no graphics worker (`remote/at-once.js`). */
            const drawsHere = Boolean(device) && !remote;
            /** Whether OpenGL's contexts are by a GPU at all, known once its core is here
             * (`bringGl`). The processor draws otherwise, as it does a context on a bitmap. */
            let playsGl = false;
            /**
             * Has a library's part of the drawing APIs here, and what plays its devices
             * loaded in the graphics worker, before the program calls it: one that waits
             * on the worker for an answer may wait for nothing else. Null where there is
             * nothing to wait for, a library the bottle lacks among them.
             *
             * @param {string} library @returns {Promise<void> | null}
             */
            state.bring = library=>{
                const drawn = DRAWING_LIBRARIES[library];
                if (drawn === undefined || (stack && !stack.libraries.includes(library)))
                {
                    return null;
                }
                // Asked at every SwapBuffers, so nothing is made where all is here.
                return here.has(drawn.code) && (workerLink === null || drawn.played === undefined
                    || inWorker.has(drawn.played)) ? null : broughtNow(drawn);
            };
            /** What a root played on this thread reads of the process (`remote/at-once.js`). */
            // cold: once a root.
            const processHere = ()=>({
                run: config?.run, device: device?.device,
                ram: /** @type {Uint8Array} */ (memory.shared()),
                table: { frames: memory.framesAt(), frameCount: memory.frameCount(),
                    base: memory.ramStart(), entryBytes: config?.run.entryBytes },
                pointerSize: /** @type {4 | 8} */ (config?.pointerSize === 8 ? 8 : 4),
                holdPages: (/** @type {number} */ address, /** @type {number} */ length,
                    /** @type {any} */ reader, /** @type {boolean | undefined} */ anyway,
                    /** @type {boolean | undefined} */ short)=>
                    memory.holdPages(address, length, reader, anyway, short) ?? null });
            const playedHere = (/** @type {any} */ factory, /** @type {any} */ rootServices)=>{
                const { openglHere } = apiCode.get('openglHere');
                state.glHere = openglHere(answering(factory), rootServices, processHere());
                return state.glHere;
            };
            /** What makes the contexts a program's calls are answered by. @param {any} factory */
            const answering = factory=>
                apiCode.get('openglModel').openglModel(config?.run, factory);
            /**
             * What draws an API on this thread, loaded before a program calls it. It has no other
             * renderer: one that does not come is the program's loss, said at once.
             *
             * @param {'direct3dHere' | 'direct3d10Here' | 'openglHere'} part
             * @param {string} api  for the journal
             */
            const broughtHere = async(part, api)=>{
                try
                {
                    // A player reads the program's memory where it lies.
                    if (!config?.run || !memory.shared() || memory.framesAt() < 0)
                    {
                        throw new Error('the program\'s memory is not one its threads share');
                    }
                    // cold: once a process.
                    await apiCode.load(part);
                    // cold: as above.
                    await apiCode.get(part).bringPlayer();
                }
                catch (e){
                    config?.divergence?.(api, 'nothing is drawn: there is no graphics thread, and'
                        + ` its renderer did not come here: ${
                            e instanceof Error ? e.message : String(e)}`, 'loss');
                    throw e;
                }
            };
            /** OpenGL's core, before a program calls it: what answers, and here what draws. */
            const bringGl = async()=>{
                // cold: once a process.
                await Promise.all([apiCode.load('openglModel'),
                    drawsHere ? broughtHere('openglHere', 'OpenGL') : null]);
                playsGl = true;
            };
            /**
             * What a library lacks here and in the graphics worker, on its way. Apart from the
             * question, which would make these functions' scope each time it is asked.
             *
             * @param {import('./api-code.js').Drawn} drawn @returns {Promise<void>}
             */
            const broughtNow = async({ code, played })=>{
                await Promise.all([
                    here.has(code) ? null : Promise.all([apiCode.load(code),
                        code === 'opengl' && (drawsHere || remote) ? bringGl()
                            : code === 'direct3d' && drawsHere
                                ? broughtHere('direct3dHere', 'Direct3D')
                                : code === 'direct3d10' && drawsHere
                                    ? broughtHere('direct3d10Here', 'Direct3D 10') : null])
                        .then(()=>loadGuestCode(config?.pointerSize === 8 ? 64 : 32))
                        .then(()=>{
                            here.add(code);
                        }),
                    workerLink === null || played === undefined || inWorker.has(played) ? null
                        : workerLink.call('graphics', 'bring', [played]).then(()=>{
                            inWorker.add(played);
                        }),
                ]);
            };
            /**
             * What a root's DXT blocks become, for a factory's own ask or the
             * configuration's. A root drawn in the graphics worker carries the ask
             * there, and that worker's device grants it (`remote/worker.js`): this
             * thread may have no device, or not the one that draws.
             *
             * @param {any} [caps]
             * @returns {{ on: boolean, astc: boolean }}
             */
            const blocksFor = caps=>{
                const asked = caps?.compressedTextures ?? askedBlocks;
                return remote ? { on: asked, astc: asked } : blockTexturesOn(asked, ownFeatures);
            };
            // What a report says of it: here, what this thread's device took; with
            // a graphics worker, what the worker's said it took (`diagnostics`).
            state.blockCompression = remote ? { asked: askedBlocks }
                : blockTexturesOn(askedBlocks, ownFeatures);
            /**
             * Names of the run's cache a root drawn on this thread keeps its
             * texels under (`internal/texel-store.js`), as a root in the
             * graphics worker is given its own there (`remote/connect.js`): one
             * owner a root, numbered by the run's keeper, let go of with this
             * machine.
             */
            const ownTexels = ()=>{
                const owned = cache.owner('texels');
                if (owned)
                {
                    state.texelOwners.push(owned);
                }
                return owned;
            };
            // Drawn elsewhere, each root is given what it shares there (`remote/connect.js`).
            const shares = createShares();
            /** Those of the recorded sides of roots drawn here, numbered as the players' own. */
            const sharesRecorded = createShares();
            let sharers = 0;
            /**
             * A Direct3D 8 or 9 root, drawn here or in the graphics worker.
             *
             * @param {'d3d8' | 'd3d9'} name @param {'createDirect3D8' | 'createDirect3D9'} make
             * @param {any} services
             */
            const direct3d = (name, make, services)=>{
                if (device && services.driverRules === 'current')
                {
                    config?.divergence?.('Direct3D', "driverRules 'current': its renderer in Rust"
                        + " follows the 'legacy' ones alone");
                }
                const factory = /** @type {(services: any) => any} */ (
                    apiCode.get('direct3d')[make]);
                if (remote)
                {
                    return remote.root(name, factory, services, cache);
                }
                // A root that draws nothing has no renderer: it keeps no
                // texels, so it holds no names for them.
                const own = { ...services, texelCache: device ? ownTexels() : null, scratches,
                    holds, ...name === 'd3d9'
                        ? { sharing: shares.of(++sharers, services.backend) } : {} };
                return drawsHere
                    ? rootHere(apiCode.get('direct3dHere').direct3dHere.bind(null, name), factory,
                        own) : factory(own);
            };
            /**
             * @param {(factory: any, services: any, process: any) => { root: any,
             *     close: () => void }} play  what records a root and plays it, on this thread
             * @param {any} factory @param {any} services
             */
            const rootHere = (play, factory, services)=>{
                const sharing = sharesRecorded.of(sharers);
                // cold: once a root.
                const made = play((/** @type {any} */ recorded)=>factory({ ...recorded, sharing }),
                    services, processHere());
                state.playedHere.push(made);
                return made.root;
            };
            /**
             * Direct3D 10's root, drawn here or in the graphics worker.
             *
             * @param {import('./d3d10/device.js').DeviceOptions} options
             */
            const direct3d10 = options=>{
                const { createDirect3D10 } = apiCode.get('direct3d10');
                if (remote)
                {
                    return remote.root('d3d10', createDirect3D10, options, cache);
                }
                const own = { ...options, sharing: shares.of(++sharers, options.backend) };
                return drawsHere ? rootHere(apiCode.get('direct3d10Here').direct3d10Here,
                    createDirect3D10, own) : createDirect3D10(own);
            };

            /**
             * The draw check's live switch (`checkDraws` below): how many times
             * it was turned on, 0 while it is off.
             */
            const drawCheck = { turn: 0, turns: 0 };

            /** Everything an API needs from outside itself, in one place. */
            const services = {
                /** The run whose memory what the services keep is placed in (Cellar's). */
                run: config?.run,
                /** The guest memory port at the process's width (`system/port.js`). */
                guest: memory.port(config?.pointerSize === 8 ? 8 : 4),
                /** @param {number} address @param {number} length */
                readMemory: (address, length)=>memory.readBytes(address, length),
                /**
                 * The bytes themselves rather than a copy, valid until the guest
                 * runs again: for a path that reads a block on every call.
                 *
                 * @param {number} address @param {number} length
                 */
                windowMemory: (address, length)=>memory.window(address, length),
                /**
                 * The RAM over shared memory, byte 0 at address 0, read and
                 * written in place by any thread; null where it is not shared.
                 *
                 * @returns {Uint8Array | null}
                 */
                sharedMemory: ()=>memory.shared() ?? null,
                /**
                 * Where a command ring lies in that RAM for as long as it is there
                 * (`memory.pinnedRun`), or -1 where it is to be read by its address.
                 *
                 * @param {number} address @param {number} length
                 */
                placedRun: (address, length)=>memory.pinnedRun(address, length, 'rings'),
                /**
                 * Where bytes lie in the run's memory until anything else runs, or -1 where they
                 * are in no one piece of it: what a blit in Rust reads.
                 *
                 * @param {number} address @param {number} length
                 */
                liesAt: (address, length)=>(memory.ramInRun()
                    ? memory.contiguous(address, length)?.byteOffset ?? -1 : -1),
                /** The same to write, until it is closed; null where it cannot be lent.
                 * @param {number} address @param {number} length */
                lend: (address, length)=>(memory.ramInRun()
                    ? memory.writable(address, length) : null),
                /**
                 * The memory that RAM is a part of, for what Rust reads of a ring; null where it is
                 * none of the run's.
                 */
                ringMemory: ()=>(config?.run && memory.ramInRun() ? config.run.memory : null),
                /** The ring's end, before its memory goes back.
                 * @param {number} address @param {number} length */
                unpinRun: (address, length)=>memory.unpinRun(address, length, 'rings'),
                /** Pages held to count who touches them (`lock-touches.js`), as `holdPages`. */
                watchPages: (/** @type {number} */ address, /** @type {number} */ length,
                    /** @type {any} */ reader)=>memory.holdPages(address, length, reader, true),
                pumpMemory: kernel.pumpMemory,
                outsideFrames: (/** @type {() => any} */ wait)=>memory.outsideFrames(wait),
                /**
                 * Watches a range for writes: what a draw from a dynamic buffer
                 * compares is the pages written since its last look.
                 *
                 * @param {number} address @param {number} length
                 */
                watchWrites: (address, length)=>memory.watchWrites(address, length) ?? null,
                indexReads: state.indexReads,
                /**
                 * The number of the last write to a range's pages, for a reader that keeps what
                 * it worked out of them; null where the engine keeps no watch.
                 *
                 * @param {number} address @param {number} length
                 */
                lastWrite(address, length){
                    const written = memory.watchWrites(address, length, true);
                    return typeof written === 'number' ? written : null;
                },
                /**
                 * A diagnostic: each draw from a buffer recorded for the
                 * graphics worker compares what it reads with what the worker
                 * was sent of it (`remote/draw-check.js`), while switched on.
                 */
                checkDraws: ()=>drawCheck.turn,
                /** A dword, read in place. @param {number} address */
                readU32: address=>memory.readU32(address),
                /**
                 * A pointer of the process's width (4 or 8 bytes), read and
                 * written whole by the memory layer: the one place a pointer's
                 * upper half is made.
                 *
                 * @param {number} address @param {4 | 8} bytes
                 */
                readPointer: (address, bytes)=>memory.readPointer(address, bytes),
                /** @param {number} address @param {number} value @param {4 | 8} bytes */
                writePointer: (address, value, bytes)=>memory.writePointer(address, value, bytes),
                /**
                 * A dword, written in place: an out-parameter without an array
                 * made to carry its four bytes.
                 */
                writeU32: (/** @type {number} */ address, /** @type {number} */ value)=>
                    memory.writeU32(address, value),
                /**
                 * `count` floats, decoded straight into `into` -- no window, no
                 * copy, no `DataView` -- for a fixed-count vector argument a
                 * handler consumes before it returns.
                 *
                 * @param {number} address @param {number} count @param {number[]} into
                 */
                readF32sInto: (address, count, into)=>memory.readF32sInto(address, count, into),
                /** @param {number} address @param {Uint8Array} bytes */
                writeMemory: (address, bytes)=>memory.writeBytes(address, bytes),
                /** @param {number} address @param {number} value @param {number} length */
                fillMemory: (address, value, length)=>memory.fillBytes(address, value, length),
                /**
                 * A dword swapped only if it holds `expected`, indivisible against
                 * the guest's threads on the process's other executors: a word
                 * a guest routine takes with `lock cmpxchg` that the host also
                 * moves. Answers what the word held.
                 */
                compareExchangeU32: (/** @type {number} */ address, /** @type {number} */ expected,
                    /** @type {number} */ value)=>memory.compareExchangeU32(address, expected, value),
                /**
                 * A dword read in order after the store it finds, against the
                 * guest's threads on the process's other executors: a ring
                 * record's length, which a routine publishes with `xchg` once
                 * the record is written.
                 */
                loadU32: (/** @type {number} */ address)=>memory.loadU32(address),
                /**
                 * Whether the guest may write `length` bytes at an address: an
                 * out-parameter the system probes before it writes through it,
                 * answering E_INVALIDARG where Windows could not write.
                 *
                 * @param {number} address @param {number} length
                 */
                writable: (address, length)=>win32.writable(address, length),
                /** How many bytes a surface of this size needs. */
                allocate: (/** @type {number} */ bytes)=>new Uint8Array(bytes),
                screen: config?.screen ?? { width: 640, height: 480, bitsPerPixel: 32 },
            };

            /** The table of the process's DirectDraw objects, made with the first of them. */
            const drawTable = ()=>(state.drawTable
                ??= new (apiCode.get('direct3d').DirectDrawTable)(services.run,
                    { pointerSize: config?.pointerSize === 8 ? 8 : 4, scratches,
                        divergence: config?.divergence }));

            /** @type {Record<string, any>} */
            const factories = {
                /** @returns {any} */
                ddraw: (/** @type {any} */ options)=>apiCode.get('direct3d').createDirectDraw({
                    ...services,
                    table: drawTable(),
                    // A surface's pixels are an address the program writes through
                    // and the presenter reads back, so they come out of the guest's
                    // heap -- not the byte arrays the services hand the others.
                    divergence: config?.divergence,
                    allocate: config?.allocate,
                    free: config?.free,
                    screenWidth: services.screen.width,
                    screenHeight: services.screen.height,
                    ...options,
                }),
                // The backend draws but does not make samplers, so the device it
                // draws through is the one that hands it that ability. Asking for
                // the backend here is what builds it: a program reaching this call
                // is about to draw.
                /** @returns {any} */
                d3d8: (/** @type {any} */ caps)=>direct3d('d3d8', 'createDirect3D8', {
                    ...caps,
                    // Asked by the configuration, granted by the device that
                    // draws: kept blocks are four to eight times less to upload
                    // and to hold, and spare the program decoding every texture.
                    compressedTextures: blocksFor(caps).on,
                    astcTextures: blocksFor(caps).astc,
                    videoMemory: card.memory,
                    // Asked for only when this build has a GPU, as Direct3D 9's
                    // is: a device made in a headless assembly still keeps and
                    // answers every state a program sets.
                    backend: device && !remote ? api.backend() : undefined,
                    // What a draw reads; where a lock of a render target brings
                    // its pixels back before the pointer is handed out.
                    guest: services.guest,
                    // What a buffer's unlock uploads, and a recording sends, is
                    // the pages written since: without it every byte is compared.
                    watchWrites: services.watchWrites,
                    lastWrite: services.lastWrite,
                    indexReads: services.indexReads,
                    checkDraws: services.checkDraws,
                    createSampler: device ? (/** @type {any} */ descriptor)=>
                        device.device.createSampler(descriptor) : undefined,
                    // Where a locked surface or buffer's bytes live. It has to be
                    // memory the guest can write through, because the unlock reads
                    // back exactly what it wrote.
                    allocate: config?.allocate,
                    // And the way to give it back. A texture's pixels come out of
                    // the one arena the guest allocates from, and a program sizes
                    // its own asset cache from what that arena reports free -- so
                    // holding the pixels of a texture nobody references tells the
                    // program to stop keeping things.
                    free: config?.free,
                    // Rides on the device handle because that object reaches this
                    // layer exactly as the assembling caller wrote it, and a
                    // per-draw account of a frame is a thing only that caller can
                    // decide it wants: it costs a transform of every vertex.
                    dumpDraws: knobs?.dumpDraws === true,
                    dumpEvery: knobs?.dumpEvery,
                    maxDraws: knobs?.maxDraws,
                    divergence: config?.divergence,
                    skipTexture: knobs?.skipTexture,
                    probeTexture: knobs?.probeTexture,
                    fog: knobs?.fog,
                    mips: knobs?.mips,
                    nanProbe: knobs?.nanProbe,
                    driverRules: config?.driverRules,
                    ...cardCaps(card, { vertex: { major: 1, minor: 1 },
                        pixel: { major: 1, minor: 4 } }),
                    verifyDynamic: config?.verifyDynamic,
                    onDeviceLost,
                    // Where a full-screen device's gamma ramp is shown.
                    gamma: displayGamma,
                    frames,
                }),
                // The same wiring, except that the backend is asked for only when
                // this build has a GPU: a Direct3D 9 object made in a headless
                // assembly still answers everything a program can ask about state,
                // which is what "degraded, not broken" means for this layer.
                /** @returns {any} */
                d3d9: (/** @type {any} */ caps)=>direct3d('d3d9', 'createDirect3D9', {
                    ...caps,
                    ...cardCaps(card, { vertex: { major: 3, minor: 0 },
                        pixel: { major: 3, minor: 0 } }),
                    // The answer Direct3D 8 gets. DXT is legal whatever it is
                    // (CheckDeviceFormat): a device told no decodes the blocks.
                    compressedTextures: blocksFor(caps).on,
                    astcTextures: blocksFor(caps).astc,
                    videoMemory: card.memory,
                    takesSources: true,
                    // As the core that plays it has them (decision A86).
                    extendedVertexFloats: drawnInRust(config?.rust, 'd3d9'),
                    backend: device && !remote ? api.backend() : undefined,
                    // Nothing drawn on purpose: an occlusion query answers that
                    // everything was seen, so the program culls nothing it would
                    // draw on a GPU and runs the work it would run there.
                    drawsNothing: !drawing,
                    // What a draw reads, a dynamic buffer's in place; the copies
                    // between surfaces (UpdateSurface, StretchRect,
                    // GetRenderTargetData) move bytes only through it, the seam
                    // makes none of them itself.
                    guest: services.guest,
                    // The pages written since, as Direct3D 8 is given them.
                    watchWrites: services.watchWrites,
                    lastWrite: services.lastWrite,
                    indexReads: services.indexReads,
                    checkDraws: services.checkDraws,
                    createSampler: device
                        ? (/** @type {any} */ descriptor)=>device.device.createSampler(descriptor)
                        : undefined,
                    allocate: config?.allocate,
                    free: config?.free,
                    // The same per-draw account and the same knobs Direct3D 8
                    // takes, for the same reason.
                    dumpDraws: knobs?.dumpDraws === true,
                    dumpEvery: knobs?.dumpEvery,
                    maxDraws: knobs?.maxDraws,
                    divergence: config?.divergence,
                    skipTexture: knobs?.skipTexture,
                    probeTexture: knobs?.probeTexture,
                    fog: knobs?.fog,
                    mips: knobs?.mips,
                    nanProbe: knobs?.nanProbe,
                    driverRules: config?.driverRules,
                    verifyDynamic: config?.verifyDynamic,
                    onDeviceLost,
                    gamma: displayGamma,
                    frames,
                }),
                // OpenGL asks for a device only when there is one, so it is the
                // one API here that a headless build can run to a finished frame.
                /** @returns {any} */
                opengl: (/** @type {any} */ options)=>apiCode.get('opengl').createOpengl({
                    run: services.run,
                    presented: config?.presented,
                    // A swap waits for the blank its swap interval names, as a
                    // Present does: on the guest's clock, the thread stopped.
                    now: config?.guestNow,
                    waitUntil: config?.waitUntil,
                    guest: services.guest,
                    // A context's command ring read where it lies.
                    sharedMemory: services.sharedMemory, placedRun: services.placedRun,
                    unpinRun: services.unpinRun, ringMemory: services.ringMemory,
                    outsideFrames: services.outsideFrames,
                    screen: ()=>services.screen,
                    // A device queues the frame itself. A headless build
                    // draws on the processor and presents guest pixels.
                    backend: device && playsGl ? ()=>api.backend() : undefined,
                    createSampler: device && playsGl
                        ? (/** @type {any} */ descriptor)=>device.device.createSampler(descriptor)
                        : undefined,
                    // The answer the other APIs get, and ASTC for DXT1 where the
                    // device has no BC.
                    compressedTextures: blocksFor(options).on,
                    astcTextures: blocksFor(options).astc,
                    // Made only where the contexts draw here, on a device or on
                    // the processor: a root in the graphics worker is given names
                    // of its own there.
                    texelCache: remote ? null : ownTexels(),
                    // The RGBA a context drawn on the processor here samples, and
                    // every buffer object's store, which a recorded context keeps
                    // too: it answers the program's reads of it.
                    holds,
                    watchWrites: (address, length)=>memory.watchWrites(address, length, true),
                    frameQueued,
                    // The same per-draw account the Direct3D 8 device takes, on
                    // the device handle for the same reason: only the assembling
                    // caller decides it wants one.
                    dumpDraws: knobs?.dumpDraws === true,
                    dumpEvery: knobs?.dumpEvery,
                    maxDraws: knobs?.maxDraws,
                    skipTexture: knobs?.skipTexture,
                    probeTexture: knobs?.probeTexture,
                    keepImages: knobs?.keepImages,
                    digestTexels: knobs?.digestTexels === true,
                    verifyBlock: knobs?.verifyBlock === true,
                    // Which window a DC belongs to is GDI's knowledge, and the
                    // pixel format belongs to the window: without this every DC
                    // would be a drawable of its own and a format set on one
                    // would be lost to the next.
                    /** @param {number} hdc */
                    describeDrawable: hdc=>win32.gdi().describeDrawable(hdc),
                    /** @param {number} window */
                    windowLives: window=>win32.windows().some(
                        (/** @type {{ hwnd: string }} */ each)=>Number(each.hwnd) === window),
                    // A context on a memory DC draws into the bitmap selected
                    // there (`wgl-bitmap.js`).
                    /** @param {number} hdc */
                    bitmapSurface: hdc=>win32.gdi().bitmapSurface?.(hdc) ?? null,
                    // A pbuffer's DC is GDI's, so GetPixelFormat and every other
                    // call naming it finds one (WGL_ARB_pbuffer).
                    /** @param {number} width @param {number} height */
                    createPbufferDc: (width, height)=>win32.gdi().createPbufferDc?.(width, height)
                        ?? 0,
                    /** @param {number} hdc */
                    deleteDc: hdc=>win32.gdi().deleteSurfaceDc?.(hdc),
                    // WGL's refusals are read with GetLastError.
                    /** @param {number} code */
                    setLastError: code=>win32.setLastError(code),
                    // A context is current on one thread at a time, and another
                    // thread's MakeCurrent or DeleteContext of it is ERROR_BUSY.
                    currentThread: ()=>bridge.callerThread()?.id ?? 0,
                    onThreadEnd: listener=>kernel.onThreadEnd((/** @type {any} */ thread)=>
                        listener({ id: thread.id, teb: thread.tebAddress ?? 0 })),
                    // The debug callback (4.3) runs on the thread whose call
                    // made the message.
                    /** @param {{ entry: number, args: number[] }} guestCall */
                    callGuest: guestCall=>bridge.callGuest({ ...guestCall,
                        thread: bridge.callerThread() }),
                    // Where the routines of a context's command ring find its
                    // block: the calling thread's TEB.
                    currentTeb: ()=>bridge.callerThread()?.tebAddress ?? 0,
                    /** @param {number} teb */
                    threadStands: teb=>kernel.standsOutside(teb),
                    // On the configuration rather than the device handle: it
                    // concerns the build that has no device.
                    raster: drawing ? config?.raster : false,
                    keepDraws: config?.keepDraws,
                    // With a graphics worker, contexts keep their state here and
                    // draw there, as Direct3D 8 and 9 devices do.
                    remote: !playsGl ? undefined : !remote ? playedHere
                        : (/** @type {any} */ factory, /** @type {any} */ rootServices)=>
                            remote.root('opengl', answering(factory), rootServices, cache),
                    ...options,
                }),
                // Direct3D 10's entry points (`d3d10/root.js`), with the GPU
                // they draw through: here, or in the graphics worker, where the
                // root the program gets is a recorded one (`remote/d3d10.js`).
                // `caps.factoryOptions`: the seam's window and display answers.
                /** @returns {any} */
                d3d10: (/** @type {any} */ caps)=>direct3d10({
                    run: services.run,
                    factoryOptions: caps?.factoryOptions,
                    // Each resource's bytes, held in the run's cache; the played
                    // side in the graphics worker holds its own under the root's
                    // names there.
                    holds,
                    backend: device && !remote ? api.backend() : undefined,
                    createSampler: device && !remote
                        ? (/** @type {any} */ descriptor)=>device.device.createSampler(descriptor)
                        : undefined,
                    divergence: config?.divergence,
                    // The answer the other APIs get.
                    compressedTextures: blocksFor(caps).on,
                    astcTextures: blocksFor(caps).astc,
                    // A timestamp query is read against the program's own timers,
                    // which run on the guest's clock, as the raster does.
                    now: config?.guestNow,
                    // Only a device made with the feature can leave depth
                    // unclipped, which is what DepthClipEnable = FALSE asks.
                    depthClipControl: gpuHas('depth-clip-control') === true,
                    // What CheckFormatSupport may claim of the formats a GPU
                    // has or draws into only with a feature; with no GPU, all
                    // Direct3D has, as nothing is drawn.
                    formatsTier1: gpuHas('texture-formats-tier1'),
                    rg11b10Renderable: gpuHas('rg11b10ufloat-renderable'),
                    frames,
                    // What a program maps lives in its own memory, so a map
                    // hands out an address and an unmap reads what it wrote
                    // (the pages written, where the engine watches them).
                    guest: config?.allocate ? {
                        memory: services.guest,
                        allocate: config.allocate,
                        free: config.free,
                        watchWrites: services.watchWrites,
                    } : undefined,
                }),
                /** @returns {any} */
                vulkan: (/** @type {any} */ options)=>apiCode.get('vulkan').createVulkan({
                    guest: services.guest,
                    backend: ()=>api.backend(),
                    openDevice,
                    screen: ()=>services.screen,
                    // Told before there is a device to draw it.
                    compressedTextures: blockTexturesOn(askedBlocks, gpu
                        && { has: feature=>gpuHas(feature) === true }).on,
                    adapter: ()=>api.adapter(),
                    divergence: config?.divergence,
                    ...options,
                }),
            };
            for (const name of Object.keys(factories))
            {
                if (stack && !stack.apis.includes(name))
                {
                    delete factories[name];
                }
            }

            /**
             * The libraries a program links against to reach any of this.
             *
             * Built here rather than in the seam because it needs both halves: the
             * factories above, and the bridge's vtable publisher. Nothing is
             * created until a program calls one of these -- the tables are entry
             * points, not objects.
             */
            const api = {
                /**
                 * The backend, built on first use.
                 *
                 * Throws rather than returning null when there is no device: a
                 * caller that has got this far is about to draw, and a null here
                 * would fail somewhere further away with less to say.
                 */
                backend(){
                    if (!state.backend)
                    {
                        if (!device?.device)
                        {
                            throw new Error(
                                'graphics: no GPU device was supplied to this build');
                        }
                        state.backend = apiCode.get('webgpu').createBackend({
                            device: device.device,
                            queue: device.queue,
                            presentTo: device.presentTo,
                            late: (/** @type {string} */ detail)=>
                                config?.divergence?.('graphics', detail),
                            run: config?.run,
                            scratches,
                        });
                    }
                    return state.backend;
                },

                /** Whether this build can draw at all. */
                available: ()=>device !== null,

                /**
                 * Settles once the devices drawing in the graphics worker have
                 * answered the diagnostics asked of them so far: what they say
                 * comes back a message later, and a reader that asks once and
                 * reads at once reads nothing.
                 *
                 * @param {number} [deadline]  The report's deadline on the Cellar clock.
                 * @returns {Promise<void>}
                 */
                answered: deadline=>state.remote?.answered(deadline) ?? Promise.resolve(),

                /** @param {Parameters<typeof markWorkerFrame>[1]} [journal] */
                markWorkerFrame(journal){
                    if (state.remote)
                    {
                        markWorkerFrame(state.remote.measurements(), journal);
                    }
                },

                /**
                 * The hardware behind the device, as the assembling caller knows
                 * it: vendor, architecture and description as WebGPU reports them.
                 * A program asks who made its adapter before deciding how much to
                 * ask of it, and an answer it can act on has to come from here.
                 *
                 * @returns {{ vendor?: string, architecture?: string, description?: string }
                 *     | null}
                 */
                adapter: ()=>gpu,

                /** The card the machine is shown with, as every API reports it. */
                card: ()=>card,

                /**
                 * Shows a surface the guest owns.
                 *
                 * Presentation is this layer's own responsibility and was reachable
                 * only from inside it: the drawing libraries were handed a way to
                 * present and nothing else was. Anything else that has pixels for
                 * the screen -- a film a filter graph decoded, a surface another
                 * layer composed -- had nowhere to send them, and asking silently
                 * found nothing to call.
                 *
                 * Shown the way a DirectDraw primary is: as the picture of a
                 * window, under whatever is over that window.
                 *
                 * @param {import('./webgpu/internal/presenter.js').PresentableSurface} surface
                 * @param {number} [window]  The window the picture belongs to; zero
                 *     for the program's topmost.
                 * @param {boolean} [exclusive]  Whether it covers the screen.
                 * @param {import('./seam/present-window.js').Maker} [maker]  What drew it, with
                 *     which it goes.
                 */
                present: (surface, window = 0, exclusive = false, maker = undefined)=>
                    presentPrimary(surface, window, exclusive, maker),

                /**
                 * The display the program asked for. Anything drawn outside the
                 * drawing libraries -- a film, an overlay -- has to fit into this
                 * rather than resize it.
                 */
                screen: ()=>services.screen,

                /**
                 * Makes one of the APIs a program may have been written against.
                 * Named rather than exported directly, so that adding one does not
                 * change this module's shape.
                 *
                 * @param {string} name
                 * @param {any} [options]
                 */
                create(name, options){
                    const factory = factories[name];
                    if (!factory)
                    {
                        throw new Error(`graphics: no such API "${name}"`);
                    }
                    state.created.push(name);
                    return factory(options);
                },

                /** Which APIs this build can hand out. */
                apis: ()=>Object.keys(factories),
            };
            state.factories = factories;

            // The presenter is a service of the run, not of this machine. The
            // canvas, the format it was configured in, the pacer that decides when
            // a burst is delivered and the texture the primary is copied into all
            // outlive the process being drawn for -- so the assembling caller makes
            // one and hands it in, and this layer attaches its own backend and
            // address space to it rather than making a second. A build assembled
            // without one -- a test, an inspection -- gets its own, so the layer
            // still presents on its own.
            state.presenterGiven = config?.presenter != null;
            state.presenter = config?.presenter ?? createPresenter({
                device: device?.device,
                queue: device?.queue,
                screen: device?.screen,
                canvas: device?.canvas,
                now: config?.now,
                schedule: config?.schedule,
                maxFps: config?.maxFps,
                maxFrameLatency: config?.maxFrameLatency,
                frameEnds: ()=>state.backend?.counted('the end of a frame') ?? null,
                scratches,
            });
            // The backend is asked for on the first present rather than now, so a
            // build that never shows one of these surfaces never builds a GPU.
            // Everything this machine presents or claims goes through what the
            // attachment answers, so none of it outlives the machine.
            state.shown = state.presenter.attach({
                backend: ()=>api.backend(),
                foldRuns: services.guest.foldRuns,
                ...(typeof config?.processId === 'number' ? { source: config.processId } : {}),
            });

            const pixelMemory = /** @type {import('./gdi/rows.js').PixelMemory} */ (
                /** @type {unknown} */ (memory));
            /**
             * The screen, composed of the desktop's background and a surface for
             * each top-level window (`gdi/screen.js`), in guest memory so the
             * presenter reads it the way it reads a DirectDraw primary.
             */
            const screens = createScreen({
                allocate: bytes=>win32.heap().allocate(bytes, { owner: SCRATCH, whole: true }),
                free: address=>config?.free?.(address),
                memory: pixelMemory,
                size: ()=>services.screen,
                surfaceOf: hwnd=>win32.windowSurfaceOf(hwnd) ?? null,
                windows: ()=>win32.windowSurfaces(),
            });

            /** @typedef {import('./webgpu/internal/presenter.js').Picture} Picture */
            /** @type {Picture | null} The exclusive picture, kept across desktop paints. */
            let fullScreen = null;
            /** Its window, for as long as what made it is there. */
            const screenHolder = createPresentedWindow();

            /**
             * Copies the rectangles of a primary surface into a surface of the
             * display's format, the primary's rectangle at `dx`, `dy` there.
             *
             * @param {import('./webgpu/internal/presenter.js').PresentableSurface} surface
             * @param {import('./gdi/contract.js').Rect[]} region  In the primary's pixels.
             * @param {import('./gdi/screen.js').HeldSurface} target
             * @param {number} dx @param {number} dy
             */
            const copyPrimary = (surface, region, target, dx, dy)=>{
                const bytesPerPixel = surface.bitCount >>> 3;
                for (const rect of region)
                {
                    const width = rect.right - rect.left;
                    if (width <= 0 || rect.bottom <= rect.top)
                    {
                        continue;
                    }
                    const begins = surface.buffer + rect.top * surface.pitch
                        + rect.left * bytesPerPixel;
                    const span = (rect.bottom - rect.top - 1) * surface.pitch
                        + width * bytesPerPixel;
                    const rows = pixelMemory.contiguous(begins, span);
                    // Straight into its bytes where both lie in the memory in one piece, else a
                    // row at a time by the memory's own calls.
                    const whole = rows && target.surface.words && target.surface.stands?.()
                        && stillLies(pixelMemory, rows, begins) ? target.surface.bytes : null;
                    const words = whole ? null : new Uint32Array(width);
                    const out = whole ?? new Uint8Array(/** @type {any} */ (words).buffer);
                    const into = whole ? target.surface : rowsAt(pixelMemory, target);
                    const line = whole ? null : new Uint8Array(width * bytesPerPixel);
                    for (let y = rect.top; y < rect.bottom; y++)
                    {
                        const lies = (y - rect.top) * surface.pitch;
                        const row = line ?? /** @type {Uint8Array} */ (rows);
                        if (line)
                        {
                            pixelMemory.readInto(begins + lies, line.length, line);
                        }
                        const from = line ? 0 : lies;
                        const at = whole ? (y + dy) * target.pitch + (rect.left + dx) * 4 : 0;
                        if (surface.bitCount === 32)
                        {
                            putBytes(out, at, row, from, width * 4);
                        }
                        else
                        {
                            expandRow(row, width, surface.bitCount, surface.palette, out, from,
                                at);
                            // The desktop's fourth byte is padding, as GDI keeps it,
                            // not the alpha a presented row carries.
                            for (let x = at + 3; x < at + width * 4; x += 4)
                            {
                                out[x] = 0;
                            }
                        }
                        if (words)
                        {
                            into.storeWords?.(y + dy, rect.left + dx, width, words, 0);
                        }
                    }
                }
            };

            /**
             * The windows over a GPU's picture that has the screen, from the desktop composed,
             * laid over it by the presenter: a message box over a full-screen picture, which has
             * no guest bytes to compose the desktop onto. Made at the turn's end, once: a draw
             * says it is shown as it begins.
             *
             * @param {number} holder  The window whose picture has the screen.
             */
            const veilOver = holder=>{
                if (veiled === null)
                {
                    queueMicrotask(()=>{
                        const over = veiled;
                        veiled = null;
                        if (over)
                        {
                            const screen = services.screen;
                            const rects = windowsAbove(win32.windows(), over,
                                { left: 0, top: 0, right: screen.width, bottom: screen.height });
                            const desktop = rects.length > 0 ? screens.compose() : null;
                            state.shown.overlay(desktop, desktop ? rects : []);
                        }
                    });
                }
                veiled = holder;
            };
            /** The window `veilOver` is to lay windows over, 0 where they were lifted since.
             * @type {number | null} */
            let veiled = null;
            const unveil = ()=>{
                veiled &&= 0;
                state.shown.overlay(null);
            };

            /**
             * A primary belongs to the cooperative window or, without one,
             * the program's top window. Only guest pixels the size of the
             * screen need composition here. A GPU picture needs no copy.
             * @param {Picture} surface
             * @param {number} [window]  The cooperative window, or zero.
             * @param {boolean} [exclusive]
             * @param {import('./seam/present-window.js').Maker} [maker]  an OpenGL context's
             */
            const presentPrimary = (surface, window = 0, exclusive = false, maker)=>{
                const onDevice = typeof surface === 'number'
                    || state.shown.isClaimed(surface.buffer);
                fullScreen = exclusive ? surface : null;
                if (exclusive)
                {
                    screenHolder.shownIn(window, true, maker);
                }
                else
                {
                    screenHolder.clear();
                    unveil();
                    // Guest pixels go into the window's own surface, which the desktop shows.
                    if (onDevice && window !== 0)
                    {
                        state.seam?.shownIn(window, false, maker);
                    }
                    else
                    {
                        state.seam?.windowRepainted();
                    }
                }
                showPrimary(surface, window, exclusive);
            };

            /**
             * Shows it, as it is presented or again.
             *
             * @param {Picture} surface @param {number} window @param {boolean} exclusive
             */
            const showPrimary = (surface, window, exclusive)=>{
                const screen = services.screen;
                if (typeof surface === 'number' || state.shown.isClaimed(surface.buffer)
                    || surface.width !== screen.width || surface.height !== screen.height)
                {
                    state.shown.present(surface);
                    return;
                }
                composePrimary(surface, window, exclusive);
            };

            /**
             * A windowed primary fills its owner's client area. In exclusive
             * mode the primary fills the screen beneath the owner's controls
             * and the windows above it. With nothing above, show it directly.
             * @param {import('./webgpu/internal/presenter.js').PresentableSurface} surface
             * @param {number} window @param {boolean} exclusive
             */
            const composePrimary = (surface, window, exclusive)=>{
                const screen = services.screen;
                const wholeScreen = { left: 0, top: 0, right: screen.width, bottom: screen.height };
                const windows = win32.windows();
                if (!exclusive)
                {
                    const owning = primaryOwner(windows, window);
                    const top = owning
                        ? win32.windowSurfaceOf(Number(owning.hwnd)) ?? null : null;
                    const held = top ? screens.windowSurface(top.hwnd, top.rect) : null;
                    const client = owning ? intersectRect(owning.client, wholeScreen) : null;
                    if (top && held && client && !isEmptyRect(client))
                    {
                        copyPrimary(surface, [client], held, -top.rect.left, -top.rect.top);
                        screens.invalidate();
                        const shown = screens.screen();
                        if (shown)
                        {
                            state.shown.present({ ...shown, label: 'desktop',
                                prepare: screens.compose });
                            return;
                        }
                    }
                }
                const region = exclusive
                    ? uncoveredRegion(windows, window, exclusive, wholeScreen) : null;
                const target = region ? screens.screen() : null;
                if (!region || !target || (region.length === 1 && sameRect(region[0], wholeScreen)))
                {
                    state.shown.present(surface);
                    return;
                }
                state.shown.present({ ...target, label: 'desktop', prepare: ()=>{
                    screens.compose();
                    copyPrimary(surface, region, target, 0, 0);
                    // The picture is no window's: the screen is composed
                    // again once it is not shown.
                    screens.invalidate();
                } });
            };

            /**
             * The font engine: the browser's own faces through a canvas, when the
             * platform has one. Made once for every context and every font, so a
             * glyph rasterised for one dialog is the same bitmap in the next.
             * Its glyphs are pages of the run's cache (`glyphs/...`), named by
             * what they hold, so the run's processes share them; a page the
             * cache lets go of is drawn again.
             */
            const fonts = createFontEngine({
                space: cache.space('glyphs'),
                scratch: scratches('gdi/glyph-page'),
            });
            /**
             * The cell a font measures as, with its glyphs, so an extent asked
             * without a device context is summed the way a drawn string is.
             *
             * @param {import('../win32/gdi32/structs.js').LogFontFields} font
             * @returns {import('./gdi/contract.js').TextMetrics | null}
             */
            const cellOf = font=>{
                const measured = fonts.metrics(font);
                return measured ? {
                    cellWidth: measured.aveCharWidth,
                    cellHeight: measured.height,
                    ascent: measured.ascent,
                    glyphs: (text, read, arg)=>fonts.string(text, font, read, arg),
                } : null;
            };

            state.seam = createGraphicsLibraries({
                graphics: api,
                only: stack?.libraries,
                memory: services,
                // Guest memory for the state a program sets without crossing,
                // and where to say when what it set there is not what the device
                // would have accepted.
                allocate: config?.allocate,
                allocateCode: config?.allocateCode,
                guestCode: config?.guestCode !== false,
                // A 64-bit process's layouts, and no i386 guest code in it.
                pointerSize: config?.pointerSize === 8 ? 8 : 4,
                floatResult: config?.floatResult,
                // DXGI's swap chain hands out a kernel event, and its device sets one.
                events: win32.events(),
                // A shared resource's NT handle is a kernel object of the process.
                sharedHandles: win32.sharedHandles(),
                guestTraps: config?.guestTraps,
                lockTouches: config?.lockTouches === true ? bridge.progress : null,
                // Where the objects a command ring names are found (`seam/ring-names.js`).
                namesRoom: config?.run && ((/** @type {number} */ words)=>(state.ringNames
                    ??= apiCode.get('direct3d').ringWalks(config.run).root()).room(words)),
                // A full-screen Direct3D 8 or 9 device's windows: user32's own
                // calls on them, and a window procedure of the device's.
                user32: (/** @type {string} */ name)=>win32.user32(name),
                cover: (/** @type {number} */ hwnd)=>win32.coverWindow(hwnd),
                procedure: (/** @type {string} */ name,
                    /** @type {(args: number[]) => unknown} */ handler)=>
                    bridge.register(`<${name}>`, { argBytes: 16, handler }),
                answering: (/** @type {unknown} */ thread, /** @type {() => any} */ fn)=>
                    bridge.answering(thread, fn),
                free: config?.free,
                // What a program is handed to free with HeapFree itself.
                processHeapAllocate: (/** @type {number} */ bytes)=>
                    win32.processHeapAllocate(bytes) ?? 0,
                divergence: config?.divergence,
                scratches,
                // Where the work a device call does before its method -- the
                // guest's state brought to the device -- is timed, inside the
                // host call it is part of.
                phases: bridge.innerPhase,
                // The address of one of OPENGL32's own exports, which only the
                // assembling caller knows once the module is placed.
                exportAddress: config?.exportAddress,
                moduleExportAddress: config?.moduleExportAddress,
                // Where a program's cursor goes, when the host shows one.
                cursor: config?.cursor,
                // SetCursorPosition's: the system's cursor, put and read.
                placeCursor: config?.placeCursor,
                cursorAt: config?.cursorAt,
                // The clock the display's raster -- the vertical blank and the
                // scan line -- runs on: the guest's, from the assembling caller
                // that owns it, because a program that spins on the blank times
                // the spin with its own timers. The host's without one.
                now: config?.guestNow,
                // How a Present waits for the blank its interval names: the
                // calling thread stopped until then, by the assembling caller
                // that owns the threads. Without it a Present answers at once.
                waitUntil: config?.waitUntil,
                // Told of every frame a Direct3D device presents (the kernel's
                // `placement` measures by them).
                presented: config?.presented,
                // Told the resolution a device is created at, so the reported
                // screen becomes that resolution.
                resolution: config?.resolution,
                // The client area of a window, which is the size a back buffer
                // asked for as zero by zero takes. Only the layer that owns the
                // windows can measure one, and only here is it asked for.
                windowClientSize: config?.windowClientSize,
                windowExists: win32.windowExists,
                // Whether a window shows what is presented into it. A build
                // with no windows behind it shows every present.
                windowShown: win32.windowShown
                    ? (/** @type {number} */ hwnd)=>Boolean(win32.windowShown(hwnd)) : undefined,
                // A window's client area on the screen, which a DirectDraw
                // clipper given the window clips to; null for no such window.
                windowClient: (/** @type {number} */ hwnd)=>win32.windows()
                    .find((/** @type {any} */ each)=>Number(each.hwnd) === hwnd)?.client ?? null,
                // Absent in a build with no bridge behind it -- a test, an
                // inspection -- which then gets tables that refuse rather than
                // tables that publish into nowhere.
                publishInterface: config?.publishInterface ?? (()=>0),
                // And the way to give back an interface with no Release -- a
                // reflection's constant buffer -- when what handed it out ends.
                unpublishInterface: config?.unpublishInterface,
                screen: ()=>services.screen,
                onModeSet: win32.onModeSet,
                // What makes GetDC on a surface mean anything: gdi32 hands back a
                // context whose bitmap addresses the surface's own bytes, so a
                // program that gets a context and draws with GDI is drawing into
                // the surface rather than into a copy of it. Without this the
                // handle is one nothing else recognises.
                // Reached when a program asks rather than now: a build assembled
                // without win32 gets a stub, and a stub refuses -- which is the
                // right answer to GetDC and the wrong answer to starting up.
                gdi: {
                    /** @param {any} attributes */
                    createSurfaceDc: attributes=>win32.gdi().createSurfaceDc(attributes),
                    /** @param {number} handle */
                    deleteSurfaceDc: handle=>win32.gdi().deleteSurfaceDc(handle),
                    displayDc: ()=>Number(win32.user32('GetDC')?.handler([0]) ?? 0) >>> 0,
                },

                present: presentPrimary,
                // A flip ends a frame of the primary: the one the presenter
                // makes of the burst the flip is in, once that is on the queue
                // -- a Direct3D 7 target's replay, or the guest bytes' upload.
                flipQueued: ()=>{
                    config?.presented?.();
                    const burst = state.shown?.flushed() ?? null;
                    return burst ? frameQueued(burst) : null;
                },
                // A DirectDraw primary's gamma ramp is the display's.
                gamma: displayGamma,
                // What exclusive mode is lost on. Asked on each TestCooperativeLevel
                // rather than now: win32 answers about windows made later.
                deactivated: ()=>win32.applicationDeactivated() === true,
                deactivations: ()=>win32.applicationDeactivations(),

                // What a Direct3D 7 device draws with. Reached when a program
                // first asks its DirectDraw object for Direct3D, not now, so a
                // build that never gets there never builds a GPU.
                //
                // The presenter goes with it rather than only its `present`
                // function: a surface the GPU rendered into has nothing worth
                // reading in guest memory, so the device claims that address and
                // the presenter shows the texture instead of the stale bytes.
                render: ()=>({
                    // cold: only an opened Direct3D root can opt in to the processor.
                    ...drawnInRust(config?.rust, 'd3d7') && { rust: true },
                    // With a graphics worker, devices keep their state here and
                    // draw there, as Direct3D 8 and 9 devices do.
                    remote: remote
                        ? (/** @type {any} */ ddraw, /** @type {any} */ renderServices)=>
                            // cold: once a root, here or there.
                            remote.root('d3d7', ()=>null, { ...renderServices, ddraw }, cache)
                        : drawsHere ? (/** @type {any} */ ddraw, /** @type {any} */ renderServices)=>
                            // cold: as above.
                            rootHere(apiCode.get('direct3dHere').direct3dHere.bind(null, 'd3d7'),
                                // cold: as above.
                                null, { ...renderServices, ddraw })
                            : undefined,
                    backend: device && !remote ? api.backend() : undefined,
                    // A DXT surface's blocks, kept as Direct3D 8 and 9 keep them.
                    compressedTextures: blocksFor().on,
                    // What a draw reads; a lock, a device context or a blit of a
                    // render target brings what the GPU drew back there first.
                    guest: services.guest,
                    createSampler: device
                        ? (/** @type {any} */ descriptor)=>device.device.createSampler(descriptor)
                        : undefined,
                    // The same per-draw account Direct3D 8 and 9 take.
                    dumpDraws: knobs?.dumpDraws === true,
                    dumpEvery: knobs?.dumpEvery,
                    maxDraws: knobs?.maxDraws,
                    skipTexture: knobs?.skipTexture,
                    probeTexture: knobs?.probeTexture,
                    driverRules: config?.driverRules,
                    presenter: state.shown,
                    scratches,
                    holds,
                    texelCache: device && !remote ? ownTexels() : null,
                    divergence: config?.divergence,
                }),

                // Enumeration is the one thing here that runs guest code: the
                // program passes a function and expects to be called back once per
                // mode or surface, with a descriptor it can read for the duration
                // of the call.
                /** @param {any} call */
                callGuest: call=>bridge.callGuest(call),
                currentThread: ()=>bridge.callerThread(),
                scratch: {
                    /** The process heap holds each small block's size in guest memory.
                     * @param {number} bytes */
                    allocate: bytes=>win32.processHeapAllocate(bytes),
                    /** @param {number} address */
                    free: address=>win32.heap().free(address),
                },
            });

            /**
             * Whether this instance is still open. There is no value that stands
             * in for a drawing API -- a backend, a device factory, a GDI drawing
             * -- so a call into a machine that has been disposed is answered the
             * way a build with no graphics layer at all answers it: the stub's
             * refusal. `graphics: null` in a configuration gets the same shape,
             * and a program that reaches it fails where it can see it rather than
             * dereferencing what disposal took away.
             */
            const live = ()=>!state.disposed;
            /** @param {string} name */
            const refuse = name=>{
                const error = /** @type {Error & { code: string }} */ (
                    new Error(`NOT_IMPLEMENTED: graphics.${name}`));
                error.code = 'NOT_IMPLEMENTED';
                throw error;
            };
            /**
             * @param {string} name
             * @param {(...args: any[]) => any} method
             * @returns {(...args: any[]) => any}
             */
            const guarded = (name, method)=>(...args)=>{
                if (!live())
                {
                    refuse(name);
                }
                return method(...args);
            };

            /**
             * GDI's own drawing, for the device contexts win32 keeps: the
             * engine a context is bound to, and the pixels a context draws
             * into -- a bitmap's own bytes in guest memory for a memory
             * context, a view of the desktop for a context over a window. One for the
             * layer's life: it is asked for at every text's width and every paint pass.
             */
            const gdi = {
                /** @param {{ objects: any, metrics: (font: number) => any }} options */
                create(options){
                    if (!config?.run)
                    {
                        throw new Error('graphics: GDI draws in the run\'s memory, and'
                            + ' there is no run');
                    }
                    return createGdiDrawing({ ...options, fonts, run: config.run });
                },
                /**
                 * What the font engine measures for a font, or null when
                 * there is no engine and the bookkeeping half's estimate stands.
                 *
                 * @param {import('../win32/gdi32/structs.js').LogFontFields} font
                 */
                fontMetrics: font=>fonts.metrics(font),
                /**
                 * One character's coverage in a font, read in place
                 * (`gdi/fonts.js` `GlyphReader`), or null without an engine:
                 * what D3DX's font draws its text from, as GDI does.
                 */
                glyph: fonts.glyph,
                /**
                 * A program's own font, under its family name, for as long as
                 * the run lasts: AddFontMemResourceEx's.
                 *
                 * @param {string} family @param {Uint8Array} bytes
                 */
                addFont: (family, bytes)=>fonts.addFace(family, bytes),
                /**
                 * How wide a string is in a font, or null without an engine.
                 *
                 * @param {import('../win32/gdi32/structs.js').LogFontFields} font
                 * @param {string} text
                 */
                textWidth: (font, text)=>{
                    const cell = cellOf(font);
                    return cell ? textExtent(text, cell) : null;
                },
                /**
                 * @param {{ kind: string, window?: number, background?: boolean,
                 *     bounds?: { left: number, top: number, right: number, bottom: number }
                 *     | null }} dc
                 *     A window context names the screen rectangle it may
                 *     draw in, in screen coordinates; absent, the whole screen.
                 * @param {{ width: number, height: number, bitCount: number, bits?: number,
                 *     topDown?: boolean, palette?: number[], format?: string,
                 *     pixels?: Uint8Array, pitch?: number }} bitmap
                 *     A device-dependent bitmap carries its own `pixels`; a DIB
                 *     section's `bits` are a guest address.
                 */
                surfaceFor: (dc, bitmap)=>{
                    if (dc.kind !== 'memory')
                    {
                        return screens.surfaceFor(dc);
                    }
                    if (bitmap.pixels)
                    {
                        return surfaceForDdb(bitmap);
                    }
                    const bits = bitmap.bits ?? 0;
                    if (bits === 0)
                    {
                        return null;
                    }
                    // The bitmap's own bytes, not a copy: a program draws into
                    // a DIB section and reads the pixels back through the
                    // pointer it was given, so the drawing has to land there.
                    // A section over memory the program laid out says its own stride.
                    return surfaceAt(pixelMemory, bits, { ...bitmap,
                        pitch: bitmap.pitch ?? dibPitch(bitmap.width, bitmap.bitCount) });
                },
                /** The screen's pixels as composed now, or null in a build with no heap for them. */
                desktop: ()=>{
                    const held = screens.compose();
                    return !held || held.surface.words ? held?.surface ?? null
                        : { ...held.surface, offset: 0,
                            bytes: services.windowMemory(held.buffer,
                                held.pitch * held.height) };
                },
                /**
                 * Shows the screen. Called after a paint pass and after a
                 * draw; the presenter coalesces what arrives within one flush
                 * anyway. A draw on a window or the background has the screen
                 * composed again; one on the screen itself is shown as drawn.
                 *
                 * @param {{ window?: number, background?: boolean }} [dc]
                 */
                presentDesktop: dc=>{
                    screens.drawnOn(dc);
                    // A picture that has the screen to itself is what is on it:
                    // the windows under it are not seen, and the ones over it
                    // are composed onto it, so a paint pass shows the picture
                    // again rather than the desktop over it. The cooperative
                    // window hidden still holds it: a launcher that hides its
                    // dialog and loads in a window of its own leaves the last
                    // flip on the screen, and showing the desktop instead kept
                    // the dialog's controls drawn over the picture.
                    const window = screenHolder.read()?.window ?? 0;
                    const held = screenHolder.read() ? fullScreen : null;
                    const owner = held && `0x${(window >>> 0).toString(16)}`;
                    if (held && !win32.applicationDeactivated()
                        && win32.windows().some(
                            (/** @type {ListedWindow} */ listed)=>listed.hwnd === owner))
                    {
                        if (typeof held === 'number' || state.shown.isClaimed(held.buffer))
                        {
                            veilOver(window);
                        }
                        showPrimary(held, window, true);
                        return;
                    }
                    // A full-screen Direct3D device's picture is the screen too,
                    // and it lives on the GPU, not in guest memory: the desktop
                    // composed over it put the device window's own surface,
                    // black, between its frames -- a loading screen flickering
                    // at every paint. While it holds the screen its last frame
                    // stays, with the windows over it laid over it. Its window
                    // hidden, it shows nothing and the desktop is the screen: a
                    // box put up before that window first showed was laid over a
                    // frame never drawn, and the screen stayed black.
                    const covering = state.seam?.screenHeld?.() ?? 0;
                    if (covering && !win32.applicationDeactivated()
                        && windowShown(win32.windows(), covering))
                    {
                        veilOver(covering);
                        return;
                    }
                    const screen = screens.screen();
                    // A windowed device's frames - a DXGI swap chain's, a
                    // Direct3D 8 or 9 device's or chain's - are its window's
                    // client area, shown in place of what GDI drew there,
                    // whether or not its application is active
                    // (`swapChainShows`). The desktop composed again, the
                    // window's own surface black or white, would hide every
                    // frame between two presents: a click that repaints the
                    // window's border flashed it, a box over the picture stood
                    // on black, and a Direct3D 9 game's films and menus
                    // flickered at every paint pass.
                    const into = state.seam?.presentedWindow?.() ?? null;
                    desktops.window = into?.window ?? 0;
                    if (screen && into)
                    {
                        const listed = win32.windows();
                        const hex = `0x${(into.window >>> 0).toString(16)}`;
                        desktops.client = listed.find((/** @type {ListedWindow} */ each)=>
                            each.hwnd === hex)?.client ?? null;
                        desktops.screen = { width: screen.width, height: screen.height };
                        const shows = swapChainShows(listed, into, screen);
                        if (shows !== 'desktop')
                        {
                            desktops.keptBack++;
                            veilOver(into.window);
                            return;
                        }
                    }
                    unveil();
                    if (screen)
                    {
                        desktops.presented++;
                        state.shown.present({ ...screen, label: 'desktop',
                            prepare: screens.compose });
                    }
                },
                /**
                 * The display's ramp, as SetDeviceGammaRamp sets it: three
                 * channels of 256 sixteen-bit entries; null takes it back. A
                 * full-screen device's or a DirectDraw primary's ramp set after
                 * it is shown instead, until that one is taken back.
                 *
                 * @param {import('./webgpu/internal/presenter.js').GammaRamp | null} ramp
                 */
                setDisplayGamma: ramp=>displayGamma.set(DISPLAY_RAMP, ramp),
                /**
                 * The ramp the display shows through, whoever set it, or null
                 * when none was: GetDeviceGammaRamp answers the identity then.
                 */
                displayGamma: ()=>state.presenter?.gammaRamp?.() ?? null,
                /** Whether a ramp set reaches the picture at all. */
                appliesGamma: ()=>displayGamma.applies(),
            };

            // The figures a live view follows, into the log's tables once a
            // frame (`figures.js`). A device in the graphics worker says its own
            // with every present; one on this thread is asked only where there
            // is no worker, since asking a recorded device would send the
            // question to the worker as a call.
            // Its heaps, as `bytesHeldOf` says of them: nothing measures them yet,
            // and a reader of the run's memory is told so.
            log.metrics.held('graphics', 'heaps', ['engine', 'worker']);
            log.metrics.onFrame(publishFigures({
                metrics: log.metrics,
                intern: text=>log.intern(text),
                shown: ()=>state.presenter?.shown?.() ?? null,
                figures: ()=>state.seam?.figures?.() ?? null,
                worker: ()=>state.remote?.measurements() ?? null,
            }));

            current = state;
            return {
                backend: guarded('backend', api.backend),
                available: guarded('available', api.available),
                adapter: guarded('adapter', api.adapter),
                card: guarded('card', api.card),
                present: guarded('present', api.present),
                screen: guarded('screen', api.screen),
                create: guarded('create', api.create),
                apis: guarded('apis', api.apis),
                // A report may come after the machine went: nothing is asked
                // of a disposed worker end, so there is nothing to wait for.
                /** @param {number} [deadline] */
                answered: deadline=>(live() ? api.answered(deadline) : Promise.resolve()),

                /**
                 * The libraries, keyed as an import descriptor names them. The
                 * assembling caller merges these with win32's and hands the lot to
                 * the loader; nothing here needs a special case.
                 */
                libraries: guarded('libraries', ()=>state.seam.libraries),
                /** @param {string} library  Has what draws for it loaded where it draws. */
                bring: library=>(live() ? state.bring(library) : null),

                /**
                 * The calls the command rings carried, kept from now on while
                 * `count` is not 0 (`ringTrace`): a debugging switch.
                 *
                 * @param {number} [count]
                 */
                ringTrace: (/** @type {number | undefined} */ count)=>ringTrace(count),

                /**
                 * Where the play of the Direct3D 8 and 9 rings goes on this thread and what the
                 * program asked for (`ring-tally.js`), told from now on while `on`: a debugging
                 * switch.
                 *
                 * @param {boolean} [on]
                 */
                ringPlay: (/** @type {boolean | undefined} */ on)=>ringPlay(on),

                /**
                 * Which of the lends to the graphics worker were too many (`lend-tally.js`), told
                 * from now on while `on`: apart from `ringPlay`, whose times it would be in.
                 *
                 * @param {boolean} [on]
                 */
                lendPlay: (/** @type {boolean | undefined} */ on)=>lendPlay(on),

                /**
                 * Which buffers the program writes after its draws read them (`buffer-rules.js`),
                 * told from now on while `on`: every lock comes to the host meanwhile.
                 *
                 * @param {boolean} [on]
                 */
                bufferRules: (/** @type {boolean | undefined} */ on)=>bufferRulesPlay(on),

                /**
                 * Turns the draw check on or off as the program runs: each draw
                 * recorded for the graphics worker from a buffer compares the
                 * bytes it reads with what the worker was sent of them, from
                 * the moment it is on, the figures in the report's
                 * `drawChecks` (one entry each time it is turned on). Answers
                 * whether it is on.
                 *
                 * @param {boolean} on
                 */
                checkDraws: (/** @type {boolean} */ on)=>{
                    drawCheck.turn = on ? ++drawCheck.turns : 0;
                    return drawCheck.turn !== 0;
                },

                /**
                 * The pixel-format negotiation and frame presentation whose entry
                 * points GDI32 exports. win32 sits below this layer and cannot
                 * reach it, so the assembling caller hands this down.
                 */
                opengl: guarded('opengl', ()=>state.seam.opengl),

                /**
                 * The command rings of Direct3D 8 to 11 and OpenGL played where they hold
                 * `RING_DRAIN_BYTES` or more: called between the engine's turns.
                 */
                drainRings: ()=>state.seam?.drainRings?.(RING_DRAIN_BYTES),

                gdiDrawing: guarded('gdiDrawing', ()=>gdi),
            };
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            const instance = current;
            if (!instance || instance.disposed)
            {
                return {
                    name: 'graphics',
                    version: '0.1.0',
                    status: 'created',
                    metrics: {
                        apis: [],
                        libraries: [],
                        created: [],
                        seam: null,
                        shadow: null,
                        backend: null,
                        presenter: null,
                        pacing: null,
                    },
                };
            }
            const worker = instance.remote ? instance.remote.diagnostics() : null;
            return {
                name: 'graphics',
                version: '0.1.0',
                status: 'ready',
                metrics: {
                    apis: Object.keys(instance.factories),
                    // Which libraries a program can reach this layer through. It
                    // exports its own, and anything counting what is synthesised
                    // into guest memory has to include them.
                    libraries: Object.keys(instance.seam.libraries),
                    // What a program actually asked for says more about a run than
                    // what the build could have offered.
                    created: instance.created,
                    // Whether Direct3D 8 and 9 draw in the graphics worker, and
                    // how many roots it plays.
                    worker,
                    // Kept flat, where a report drops the structure above.
                    workerAnswers: worker ? worker.answers : null,
                    // How much of Direct3D 8's and 9's rings the engine's device was spared.
                    ringWalk: worker ? worker.ringWalk : 'none: no graphics worker',
                    ringNames: instance.seam.ringNames(),
                    ringReads: ringReads.line(worker?.lentReads?.dynamic),
                    ringCheck: worker?.ringCheck ?? null,
                    // While asked for (`bufferRules`).
                    bufferRules: bufferRulesPlay(undefined).join('\n') || null,
                    // DXT textures kept as BC blocks on the GPU, or decoded first:
                    // as the device that draws took them, the worker's where it draws.
                    blockCompression: worker
                        ? worker.blockCompression ?? { ...instance.blockCompression,
                            on: 'not said: no root in the graphics worker has answered' }
                        : instance.blockCompression,
                    // The device's draws and its last frame, as it counts them.
                    seam: { device: instance.seam.figures() },
                    // What this layer holds of the tab's memory (`memory-zones.js`).
                    bytesHeld: bytesHeldOf(instance.ledger, worker),
                    // The desktop shown at a paint, and kept back under a
                    // windowed swap chain's window that fills the screen.
                    desktops: { ...desktops },
                    // Draws whose indices were read again, and those that needed not.
                    indexReads: { ...instance.indexReads },
                    // Counted separately from the backend's own: a surface shown
                    // through DirectDraw never enters a drawing pass, so nothing
                    // in those numbers says whether anything reached the screen.
                    presenter: instance.presenter ? instance.presenter.diagnostics() : null,
                    // Absent in a build with no display to pace against. The pacer
                    // is the presenter's now, because the rhythm it enforces is a
                    // property of the canvas rather than of the process.
                    pacing: instance.presenter ? instance.presenter.pacing() : null,
                },
                // The textures, the shadows and the dynamic buffers each asked for its own.
                whole: ()=>{
                    const seam = instance.seam.diagnostics();
                    const backend = instance.backend?.diagnostics() ?? null;
                    return {
                        seam,
                        // What this thread's own device holds, by label (`webgpu/ledger.js`);
                        // the graphics worker's says its own.
                        gpuMemory: instance.ledger?.diagnostics() ?? null,
                        // Which renderer draws each API's roots, and how many it has had.
                        drawnBy: worker ? worker.gpuMemory?.drawnBy
                            ?? 'not said: the worker has not answered'
                            : `this thread, ${instance.glHere?.drawnBy()
                                ?? (instance.playedHere.length > 0 ? 'Direct3D in Rust'
                                    : 'in JavaScript')}`,
                        // What held a Direct3D core in Rust, and for how long at the worst.
                        rustSpent: worker?.gpuMemory?.rustSpent ?? null,
                        readyPipelines: worker?.gpuMemory?.readyPipelines ?? null,
                        // And those its draws waited for, how often and how long.
                        latePipelines: worker?.gpuMemory?.latePipelines ?? null,
                        // What the graphics worker's device was asked to do, from the start.
                        gpuWork: worker?.gpuMemory?.work ?? null,
                        // And what the device that draws holds, on a line a report keeps.
                        gpuHeld: describeHeld(worker ? worker.gpuMemory
                            : instance.ledger?.diagnostics()),
                        // Direct3D 10's and 11's rings, flat, where a report drops the
                        // structure above.
                        d3d10Rings: ringLine(seam?.direct3d10),
                        // What a program asked for that its core in Rust has not, each a loss.
                        d3d10Lacks: lacksLine(seam?.direct3d10),
                        // The bytes its resources hold in the bottle where they are drawn; the
                        // recording side's are the cache's `heldByName`.
                        d3d10Held: seam?.direct3d10?.renderer?.held ?? null,
                        // Direct3D 8's and 9's, by pool, in the program's own memory: one copy.
                        d3d9Held: seam?.device?.held ?? null,
                        // And what the backend keeps beside it, which nobody is owed.
                        d3d9Shadows: seam?.device?.shadows ?? null,
                        // OpenGL's levels kept beside the device's copy; null where it drew none.
                        openglLevels: levelsLine(seam?.openglLevels),
                        // The texels a device keeps past the call that gave them.
                        texelsHeld: seam?.device?.texelsHeld ?? null,
                        // And the rooms of the graphics worker by who asked for them, its roots'
                        // and its backend's; the program's thread's are the cache's `heldByName`.
                        workerHeld: worker?.gpuMemory?.roomsHeld ?? null,
                        // What it asked in one piece over 1 MiB; this thread's are the cache's.
                        workerLargeRooms: worker?.gpuMemory?.largeRooms ?? null,
                        // Calls the keeper's thread was a second and more to answer it, on a line.
                        workerKeeperCalls: slowCallsLine(worker?.gpuMemory?.keeperCalls),
                        // Whether the device that draws keeps a long pass whole (A361).
                        longPass: worker
                            ? worker.gpuMemory?.longPass ?? 'not said: the worker has not answered'
                            : backend?.longPass ?? null,
                        // The dynamic buffers where they are drawn, by their labels.
                        buffersHeld: !worker ? buffersHeldLine(backend)
                            : worker.gpuMemory?.buffersHeld
                                ?? 'not said: the worker has not answered',
                        // State the program set in the guest, and the calls that never
                        // crossed: the saving is a number here, not a belief.
                        shadow: instance.seam.shadow(),
                        backend,
                        // The dynamic buffers' uploads as numbers, for the same reason.
                        ...reportedBufferTotals(backend, worker),
                    };
                },
            };
        },

        async dispose(){
            const instance = current;
            if (instance)
            {
                await instance.remote?.dispose();
                instance.glHere?.close();
                for (const root of instance.playedHere.splice(0))
                {
                    root.close();
                }
                instance.ringNames?.close();
                instance.drawTable?.dispose();
                for (const owned of instance.texelOwners.splice(0))
                {
                    owned.close();
                }
                if (instance.backend)
                {
                    instance.backend.dispose();
                }
                // A process's devices go with it, and so do their ramps; the
                // display's own is the display's, and the next process sees it.
                for (const owner of instance.gammaOwners)
                {
                    if (owner !== DISPLAY_RAMP)
                    {
                        instance.presenter?.setGammaRamp?.(owner, null);
                    }
                }
                instance.gammaOwners.clear();
                // The presenter belongs to the run, not to this machine: what
                // replaces this process draws into the same canvas and the same
                // texture, so it is left as it is but for this machine's
                // attachment, which goes with it. Only a presenter this layer
                // made itself -- a build assembled without one -- is disposed
                // here.
                instance.shown?.detach();
                instance.leaveLoss?.();
                if (instance.presenter && !instance.presenterGiven)
                {
                    instance.presenter.dispose?.();
                }
                instance.disposed = true;
            }
            current = null;
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const graphicsModule = createGraphicsModule();
