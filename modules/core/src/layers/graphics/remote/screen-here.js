/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's screen on the graphics thread, which has the canvas: the end `screen-there.js` talks
 * to from the engine's.
 */

import { goesBy, portOf, sureCanvas } from '../webgpu/internal/shown-bitmaps.js';
import { bufferReaching } from '@bottlify/cellar';
import { windowsReader } from '../../../system/placed-windows.js';
import { createRunScreen } from '../webgpu/internal/run-screen.js';
import { sharedNow } from './channel.js';
import { framePresenter, rectsOf } from './pictures.js';
import { SHOWN_BYTES, openShown } from './shown.js';

/** @typedef {import('./connect.js').RunMemory} RunMemory */
/** @typedef {import('../webgpu/internal/compose.js').Rect} Rect */
/** @typedef {import('./screen-there.js').Range} Range */
/** @typedef {import('../webgpu/internal/run-screen.js').GammaRamp} GammaRamp */
/**
 * @typedef {(buffer: ArrayBufferLike, at: number, length: number) =>
 *     { tick: (at: number) => void }} ClockAt
 */

/** The screen's devices lost within this time before no other is asked for. Chosen. */
const DEVICES_LOST = 3;
const DEVICES_LOST_MS = 60000;
/** A program is faster than its display where its frames come at less than this much of a refresh:
 * one that keeps to the display comes now and then a little sooner. Chosen. */
const FASTER = 0.85;
/** How much of a refresh after one picture of such a program the next goes. Chosen. */
const SOONER = 0.9;
/** The thread's own clock. */
const TIMER = { now: ()=>performance.now(),
    after: (/** @type {() => void} */ then, /** @type {number} */ ms)=>void setTimeout(then, ms) };
/** How often the engine's thread is told what the canvas was given, while frames come. */
const TOLD_EVERY_MS = 1000;
/** Frames further apart than this, in milliseconds, are a pause. */
const SLOWEST_MS = 100;

/**
 * @param {{ scope: any, opened: () => Promise<{ run: RunMemory, device: any }>,
 *     tell: (method: string, args: any[]) => void, clockAt?: ClockAt,
 *     tryCanvas: (width: number, height: number) => any, keptCanvas?: any,
 *     timer?: typeof TIMER }} options
 *     `scope` the worker's, whose message brings the canvas, but where the run before left it
 *     (`keptCanvas`); `tell`, to the engine's `screen`
 */
export function screenHere({ scope, opened, tell, clockAt, tryCanvas, keptCanvas = null,
    timer = TIMER })
{
    /** @type {(canvas: any) => void} */
    let give = ()=>{};
    /** @type {Promise<any>} */
    const canvas = new Promise(resolve=>{
        give = resolve;
    });
    /** The canvas once it is here. @type {any} */
    let kept = null;
    const heard = (/** @type {any} */ { data })=>{
        if (data?.type === 'canvas')
        {
            data.port && goesBy(data.canvas, data.port);
            give(data.canvas);
        }
        else if (data?.type === 'picture')
        {
            takePicture(data);
        }
    };
    scope.addEventListener?.('message', heard);
    if (keptCanvas)
    {
        give(keptCanvas);
    }
    /** @type {ReturnType<typeof createRunScreen> | null} */
    let screen = null;
    /** @type {ReturnType<typeof windowsReader> | null} */
    let windows = null;
    /**
     * Each process's newest frame presented and not shown yet, null once it is shown, and when it
     * was presented, on its own thread's clock: its place stays, as a map emptied at every frame
     * is made anew.
     *
     * @type {Map<number | undefined, { frame: any, at: number }>}
     */
    const newest = new Map();
    /** How many of them wait to be shown. */
    let waiting = 0;
    /** The processes that ended: a frame of one played late is not to bring it back. */
    const ended = new Set();
    /** What a tool asked to be told (`screen-watch.js`).
     * @type {ReturnType<typeof import('./screen-watch.js').createScreenWatch> | null} */
    let watch = null;
    /** Frames a newer one took the place of before they were seen. */
    let unseen = 0;
    /** Those nobody can show: drawn on a lost device, or come while the screen has none. */
    let lostFrames = 0;
    const lose = (count = 1)=>{
        lostFrames += count;
        tell('lost', [lostFrames]);
    };
    /** The frame a tool is told of (`watch`). @type {any} */
    let shownLast = null;
    const seenNow = ()=>({ surface: screen?.standing()?.surface ?? shownLast.surface,
        frameIndex: shownLast.frameIndex });
    /** @param {{ frame: any }} one */
    const showOne = one=>{
        const { frame } = one;
        if (frame !== null)
        {
            one.frame = null;
            screen?.show(frame);
            shownLast = frame;
            watch?.shown(device, seenNow);
            shownLast = null;
        }
    };
    const show = ()=>{
        waiting = 0;
        soon = false;
        newest.forEach(showOne);
        const ms = timer.now() - newsAt;
        stood.ms = Math.max(stood.ms, ms);
        stood.times += Number(refresh > 0 && ms > 2 * refresh);
        if (newsAt - toldAt > TOLD_EVERY_MS)
        {
            toldAt = newsAt;
            const { shown = 0, within = 0 } = screen?.figures() ?? {};
            // cold: once a second
            tell('given', [{ shown, within, unseen, stoodMs: stood.ms, stoodLong: stood.times,
                refreshMs: refresh }]);
        }
    };
    /** Whether what waits is shown as this task ends. */
    let soon = false;
    /** When the first frame not shown yet came, and how long the canvas stood so since one had: the
     * longest, and how many times past two refreshes. */
    let newsAt = 0;
    const stood = { ms: 0, times: 0 };
    /** When the engine's thread was told of it last. */
    let toldAt = 0;
    /** The run's frame clock: every frame presented is in it, seen or not.
     * @type {{ tick: (at: number) => void } | null} */
    let frameClock = null;
    /** How long a refresh of the page's display is, as the page measured it; 0 until it has. */
    let refresh = 0;
    /** How far apart frames come, of late, and when the last one did. */
    let apart = SLOWEST_MS;
    let cameAt = 0;
    /** When the canvas was given a picture last, and whether the next one waits for its time. */
    let shownAt = 0;
    let timed = false;
    /**
     * Whether a frame presented now is shown as its task ends. A program no faster than its
     * display has each of them so. Of a faster one's most would never be seen, and each cost a
     * copy of the screen: one a refresh is shown, the newest, as its time comes. Shown a little
     * sooner than a refresh, so that none passes without one. A page shown by bitmaps takes them
     * at its own pace (`shown-bitmaps.js`).
     * @param {number} now
     */
    const atOnce = now=>apart >= refresh * FASTER || now - shownAt >= refresh * SOONER
        || portOf(kept) !== null;
    const inTime = ()=>{
        timed = false;
        if (waiting > 0)
        {
            shownAt = timer.now();
            show();
        }
    };
    /**
     * Shows what came when it is to be. One that is due takes along whatever waits for its time: a
     * thread with much to play comes to its timers late, and those after it would wait with it.
     * @param {number} now
     */
    const showSoon = now=>{
        if (soon)
        {
            return;
        }
        if (atOnce(now))
        {
            shownAt = now;
            soon = true;
            queueMicrotask(show);
        }
        else if (!timed)
        {
            timed = true;
            timer.after(inTime, refresh * SOONER - (now - shownAt));
        }
    };
    /**
     * Whether a picture is not to be shown: its process ended, or one presented later came before
     * it. A process's played frames and its own surfaces come by two ways.
     *
     * @param {number | undefined} source @param {number} at  when the program presented it
     */
    const late = (source, at)=>{
        const is = ended.has(source) || at < (newest.get(source)?.at ?? 0);
        unseen += Number(is);
        return is;
    };
    /**
     * A frame presented on this thread, taken as it is now and put on the canvas once the display
     * may show it (`showSoon`).
     *
     * @param {{ surface: any, frameIndex: number, source?: number, lent?: boolean }} frame
     *     `lent`: its drawer tells before the surface changes (`wrote` and those after it)
     * @param {number} at  when the program presented it
     * @param {any} [on]  the device it is on: a lost one's is no picture
     */
    const put = (frame, at, on = device)=>{
        const { source } = frame;
        if (late(source, at))
        {
            return;
        }
        if (!screen || on !== device)
        {
            lose();
            return;
        }
        screen.take(frame);
        watch?.presented(frame.frameIndex);
        const now = timer.now();
        if (waiting === 0)
        {
            newsAt = now;
        }
        showSoon(now);
        apart += (Math.min(now - cameAt, SLOWEST_MS) - apart) / 8;
        cameAt = now;
        let one = newest.get(source);
        if (one === undefined)
        {
            one = { frame: null, at };
            newest.set(source, one);
        }
        one.at = at;
        if (one.frame !== null)
        {
            unseen++;
            frameClock?.tick(now);
        }
        waiting += Number(one.frame === null);
        one.frame = frame;
    };
    /**
     * Where each process with a link of its own hands its pictures over, and says it is done.
     *
     * @type {Map<number, { taken: ReturnType<typeof openShown>, at: number, run: RunMemory }>}
     */
    const displays = new Map();
    /** The device the screen is made on. @type {any} */
    let device = null;
    /** The one made after a loss, this screen's to end. @type {any} */
    let ownDevice = null;
    /** Makes the screen on a device, once the canvas is here. @type {((on: any) => void) | null} */
    let make = null;
    /** The ramp in effect, for a screen made anew. @type {GammaRamp | null} */
    let ramp = null;
    /** While the screen has no device: its pictures wait where they lie. @type {Promise<void> | null} */
    let making = null;
    /** What uploads each process's own pictures, each into one texture.
     * @type {Map<number, ReturnType<typeof framePresenter>>} */
    const uploads = new Map();
    /** When the picture being uploaded was presented. */
    let uploading = 0;
    /** @param {number} source @param {any} picture @param {number} at */
    const upload = (source, picture, at)=>{
        // Asked before the upload: it writes over the picture that may be waiting.
        if (late(source, at))
        {
            picture.bitmap?.close();
            return;
        }
        if (!screen)
        {
            picture.bitmap?.close();
            lose();
            return;
        }
        let own = uploads.get(source);
        if (!own)
        {
            // Written again only as the next picture, which is then put here at once.
            own = framePresenter(device, frame=>put({ ...frame, lent: true }, uploading), ()=>{});
            uploads.set(source, own);
        }
        uploading = at;
        own.present({ ...picture, source });
    };
    /** A bitmap that came by message, said to be taken once it is. @param {any} picture */
    const takePicture = picture=>{
        if (making)
        {
            making.then(()=>takePicture(picture));
            return;
        }
        try
        {
            upload(picture.source, picture, picture.at);
        }
        finally
        {
            tell('taken', []);
        }
    };
    /**
     * A picture where it lies in the run's memory, read before `use` returns and then given back.
     *
     * @param {number} from  the process that handed it over
     * @param {number} at @param {number} length @param {number} serial
     * @param {(bytes: Uint8Array) => void} use
     */
    const taking = (from, at, length, serial, use)=>{
        const display = displays.get(from);
        if (!display)
        {
            return;
        }
        if (making)
        {
            making.then(()=>taking(from, at, length, serial, use));
            return;
        }
        try
        {
            use(new Uint8Array(bufferReaching(display.run.memory, at + length), at, length));
        }
        finally
        {
            display.taken.show(serial, sharedNow());
        }
    };
    /** When the screen's devices were lost, the last ones. @type {number[]} */
    const losses = [];
    /**
     * The device is gone, and with it every picture kept. What a program drew with it stays
     * lost; what its windows show from now on is drawn by another, on the same canvas. That one
     * may go too, as the GPU's process restarts; with too many in a short time it is given up.
     * The canvas goes black: nothing is left to copy the last picture from.
     *
     * @param {() => Promise<any>} another
     */
    const lost = async another=>{
        if (!make || making)
        {
            return;
        }
        /** @type {() => void} */
        let made = ()=>{};
        making = new Promise(resolve=>{
            made = resolve;
        });
        if (waiting > 0)
        {
            lose(waiting);
            waiting = 0;
            newest.forEach(one=>{
                one.frame = null;
            });
        }
        uploads.clear();
        device = null;
        screen = null;
        try
        {
            losses.push(sharedNow());
            if (losses.length > DEVICES_LOST && losses[losses.length - 1]
                - /** @type {number} */ (losses.shift()) < DEVICES_LOST_MS)
            {
                throw new Error(`${DEVICES_LOST + 1} lost within ${DEVICES_LOST_MS / 1000} s`);
            }
            const next = await another();
            ownDevice = next;
            make(next);
            /** @type {any} */ (screen).blank();
            next.lost?.then((/** @type {{ reason?: string }} */ info)=>{
                if (info?.reason !== 'destroyed')
                {
                    lost(another);
                }
            });
        }
        catch (e){
            tell('failed', [`no other GPU device for the canvas: ${
                e instanceof Error ? e.message : e}`]);
            tell('gone', []);
        }
        making = null;
        made();
    };
    return {
        put,
        lost,
        /** What the backend that draws tells of the surfaces it presented (`run-screen.js`).
         * @param {any} texture */
        wrote: texture=>screen?.wrote(texture),
        /** @param {number | null} presents */
        submitting: presents=>screen?.submitting(presents),
        /**
         * A frame about to be submitted, and presented as it is: put on the canvas by its own
         * commands where it is to be shown at once, which saves it a submit.
         *
         * @param {any} encoder @param {any} surface @param {number | undefined} source
         * @param {number} at  when the program presented it
         * @param {any} on  the device it is on
         */
        finishing(encoder, surface, source, at, on){
            if (screen && on === device && waiting === 0 && atOnce(timer.now())
                && !ended.has(source)
                && at >= (newest.get(source)?.at ?? 0))
            {
                screen.finishing(encoder, surface, source);
            }
        },
        /** @param {any} [texture] */
        overwriting: texture=>screen?.overwriting(texture),
        /**
         * The run is over here: what waits is shown, everything of the run let go of, and the
         * canvas answered for the next, null where this worker has none.
         */
        async leave(){
            scope.removeEventListener?.('message', heard);
            await making;
            show();
            // A picture is seen as the task that drew it ends, its device still there.
            await new Promise(resolve=>setTimeout(resolve));
            for (const { at, run } of displays.values())
            {
                run.give(at);
            }
            displays.clear();
            uploads.forEach(each=>each.dispose());
            uploads.clear();
            screen?.dispose();
            // Of such a canvas the page has the last picture: it need not keep the device for it.
            kept && portOf(kept) && kept.getContext('webgpu')?.unconfigure();
            // The canvas keeps it, and it whoever waits for its loss, until it is ended.
            ownDevice?.destroy?.();
            screen = windows = make = device = ownDevice = null;
            return kept;
        },
        /** The page goes for good: nothing is shown any more, and the canvas lets its pictures go. */
        destroy(){
            make && kept?.getContext('webgpu')?.unconfigure();
            ownDevice?.destroy?.();
        },
        showing: ()=>make !== null,
        figures: ()=>(make && { unseen, lost: lostFrames, refresh, stood, ...screen?.figures() }),
        answers: {
            /**
             * Whether this browser gives a worker's canvas a WebGPU context, asked of another
             * canvas: the page's cannot be taken back.
             */
            takesCanvas: ()=>Boolean(tryCanvas(1, 1)?.getContext('webgpu')),
            /** The page's display refreshes so often. @param {number} ms */
            refreshes(ms){
                refresh = ms;
            },
            /**
             * @param {Range | null} clock
             * @returns {Promise<string | null>} why the page's own is drawn on (`sureCanvas`)
             */
            async canvas(clock){
                const [came, { run, ...here }] = await Promise.all([canvas, opened()]);
                // cold: once a start
                const { canvas: given, instead } = await sureCanvas(came, here.device);
                kept = given;
                frameClock = clock && clockAt ? clockAt(bufferReaching(run.memory,
                    clock.at + clock.length), clock.at, clock.length) : null;
                make = on=>{
                    const context = given.getContext('webgpu');
                    if (!context)
                    {
                        throw new Error('the canvas gave the graphics worker no WebGPU context');
                    }
                    device = on;
                    screen = createRunScreen({ device,
                        // What is shown is what is drawn by now (`late-pipelines.js`).
                        queue: device.directQueue ?? device.queue, screen: context,
                        canvas: given, frameClock,
                        windows: ()=>windows?.windows() ?? [],
                        foreground: ()=>windows?.foreground() ?? null,
                        onFrame: ({ width, height, presented })=>
                            tell('shown', [width, height, presented]),
                        onPresentFailed: ({ message })=>tell('unshown', [message]) });
                    screen.ramp(ramp);
                };
                make(here.device);
                return instead;
            },
            /** Each picture presented is told from now on, and any may be read (`screenRead`). */
            async screenWatch(){
                const { createScreenWatch } = await import('./screen-watch.js');
                watch ??= createScreenWatch({ post: (picture, moved)=>
                    scope.postMessage(picture, moved),
                presented: (count, index)=>tell('presented', [count, index]) });
            },
            /**
             * What is seen, posted as `seen` with this ask's number: now, or of the next `most`
             * pictures each as it is shown.
             *
             * @param {number} id @param {number} most  0: now
             */
            screenRead(id, most){
                if (most > 0)
                {
                    watch?.next(most, id);
                    return;
                }
                watch?.read(device, id, screen?.standing() ?? null);
            },
            /** @param {number} at  the run's windows in its memory, -1 for none */
            async windows(at){
                const { run } = await opened();
                windows = at < 0 ? null : windowsReader({ at, buffer:
                /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
                    bufferReaching(run.memory, at + 1))) });
            },
            /** @param {number} source @returns {Promise<number>} */
            async surfaces(source){
                const { run } = await opened();
                const at = run.place(SHOWN_BYTES, { name: 'shown' });
                displays.set(source, { at, run,
                    taken: openShown(run.memory, at, true) });
                ended.delete(source);
                return at;
            },
            /**
             * @param {number} from @param {number} source  whose it is
             * @param {number} at @param {number} length
             * @param {number} width @param {number} height @param {number} bytesPerRow
             * @param {string} format @param {number} serial @param {number} presentedAt
             */
            surface: (from, source, at, length, width, height, bytesPerRow, format, serial,
                presentedAt)=>taking(from, at, length, serial, pixels=>upload(source, { pixels,
                width, height, bytesPerRow, format, frameIndex: serial }, presentedAt)),
            /** @param {number} from */
            surfacesGone(from){
                const display = displays.get(from);
                display?.run.give(display.at);
                displays.delete(from);
            },
            /**
             * @param {number} from @param {number} source @param {number} at
             * @param {number} length @param {number} width @param {number} height
             * @param {number[]} edges @param {number} serial
             */
            veil: (from, source, at, length, width, height, edges, serial)=>
                taking(from, at, length, serial, bytes=>{
                    if (!ended.has(source))
                    {
                        screen?.veil(source, { width, height }, rectsOf(edges), bytes);
                    }
                }),
            /** @param {number} source */
            unveil: source=>void screen?.unveil(source),
            /** @param {number} source */
            forgetPicture(source){
                ended.add(source);
                waiting -= Number((newest.get(source)?.frame ?? null) !== null);
                newest.delete(source);
                uploads.get(source)?.dispose();
                uploads.delete(source);
                screen?.forget(source);
            },
            /** @param {number[][] | null} set */
            ramp(set){
                ramp = set && { red: Uint16Array.from(set[0]), green: Uint16Array.from(set[1]),
                    blue: Uint16Array.from(set[2]) };
                screen?.ramp(ramp);
            },
        },
    };
}
