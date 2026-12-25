/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { atRunsEnd } from '../../../../system/run-scratch.js';
import { createPacer } from './pacer.js';
import { createFrameLatency } from './latency.js';
import { FORMAT, createRunScreen, rectBytes } from './run-screen.js';

/** @typedef {import('../../../../system/port.js').FoldRuns} FoldRuns */

/**
 * A surface in guest memory, put on the screen: the presenter's half beside the processes. The
 * other half, the run's pictures and its canvas, is `run-screen.js`.
 *
 * DirectDraw draws into guest memory: a program locks its primary surface
 * and writes pixels, or gets a device context and lets GDI write them. The
 * backend presents textures. This is what stands between the two: it keeps
 * one texture the size of the primary, and when told the primary may have
 * changed it reads the surface's bytes, turns them into the texture's
 * storage format, uploads them through the backend's own uploader and
 * presents the texture inside a frame -- so a read-back of what was shown
 * goes through the same composition the viewer sees.
 *
 * It is a service of the run, not of the machine. A process is the program
 * being executed: its textures, its buffers and its pipelines are the
 * backend's and die with it. What is on the screen is not the process's: the
 * canvas, the format it was configured in and the pacer that decides when a
 * burst is delivered outlive the process that first needed them. So this
 * object is made once, above the machines, and handed to each machine's
 * graphics layer, which attaches its own backend to it -- see `attach`. A
 * replacement then draws into the same canvas, and the last frame the parent
 * presented stays on it until the child presents its first rather than being
 * cleared.
 *
 * Two details decide whether the picture is right or merely plausible:
 *
 * - **The channel order is the storage format's, not the API's.** The
 *   texture is `bgra8unorm`, whose bytes lie in memory as B, G, R, A. A
 *   32-bit DirectDraw surface is X8R8G8B8, whose dword `0x00RRGGBB` lies in
 *   memory as B, G, R, X -- the same order, which is why it passes through
 *   with only the undefined byte replaced by an opaque alpha. The 8- and
 *   16-bit expansions are written in that byte order too, and a test pins
 *   every channel to a different value so a swap cannot hide.
 * - **One upload per burst, not per call.** A program tells this layer the
 *   screen changed once per blit, and a frame is dozens of blits. The
 *   uploads are coalesced onto a microtask: the first change in a burst
 *   schedules one flush, and the bytes travel once, after the burst.
 * - **A surface a GPU drew has no bytes worth reading.** A Direct3D render
 *   target is a DirectDraw surface by address, and its picture is in a
 *   texture, not in guest memory. Whoever drew it claims the address, and a
 *   present of that address is handed to the claimant to show its texture
 *   instead of uploading whatever the guest bytes happen to hold.
 */

/** @typedef {import('./run-screen.js').GammaRamp} GammaRamp */

/**
 * @typedef {Object} DisplayGamma
 *     The display's ramp as a drawing API reaches it: what an owner sets is
 *     shown through, and what it takes back with null no longer is.
 * @property {(owner: any, ramp: GammaRamp | null) => void} set
 * @property {() => boolean} applies  Whether a ramp set reaches the picture at all.
 */

/** @param {number} value five bits @returns {number} eight, top bits replicated */
const five = value=>(value << 3) | (value >>> 2);
/** @param {number} value six bits @returns {number} eight */
const six = value=>(value << 2) | (value >>> 4);

/**
 * A surface in the guest or the handle of a frame already queued on a device.
 * A handle names no guest bytes, even when it equals a surface address.
 * @typedef {PresentableSurface | number} Picture
 */

/**
 * @typedef {Object} PresentableSurface
 * @property {number} buffer    Guest address of row zero.
 * @property {number} width
 * @property {number} height
 * @property {number} pitch     Bytes per row, which may exceed the pixels' worth.
 * @property {number} bitCount  8, 16 or 32.
 * @property {number[] | null} palette  PALETTEENTRY dwords for an 8-bit surface.
 * @property {string} [label]   What the surface is, for the record of what was shown.
 * @property {() => unknown} [prepare]  Brings the pixels up to date, called once a
 *     burst is flushed and just before they are read: a composed screen is
 *     composed once a frame, not at every draw of the burst.
 */

/**
 * Whole-buffer views, kept while the buffer they view is the one asked of:
 * a surface is expanded a row at a time out of one memory into one target,
 * and a view made for every row would cost what it saves.
 */
const views = {
    /** @type {ArrayBufferLike | null} */ in16Of: null,
    /** @type {Uint16Array<ArrayBufferLike>} */ in16: new Uint16Array(0),
    /** @type {ArrayBufferLike | null} */ in32Of: null,
    /** @type {Uint32Array<ArrayBufferLike>} */ in32: new Uint32Array(0),
    /** @type {ArrayBufferLike | null} */ outOf: null,
    /** @type {Uint32Array<ArrayBufferLike>} */ out: new Uint32Array(0),
    // A row gathered of two pieces is read out of the target, between rows of the other memory.
    /** @type {ArrayBufferLike | null} */ gathered16Of: null,
    /** @type {Uint16Array<ArrayBufferLike>} */ gathered16: new Uint16Array(0),
};
atRunsEnd(()=>{
    views.in16Of = views.in32Of = views.outOf = views.gathered16Of = null;
    views.in16 = views.gathered16 = new Uint16Array(0);
    views.in32 = views.out = new Uint32Array(0);
});

/** A 5-6-5 pixel as its B, G, R, A word, for every pixel there is; made when first needed. */
let wide565 = new Uint32Array(0);

/** An 8-bit row's palette as B, G, R, A words, and the entries it was made from. */
const palettes = { words: new Uint32Array(256), from: /** @type {number[]} */ ([]),
    /** @type {readonly number[] | null} */ of: null };

/** What a row with no palette shows: black. */
const NO_PALETTE = new Uint32Array(256).fill(0xff000000);

/** @param {readonly number[] | null} palette */
const paletteWords = palette=>{
    if (palette === null)
    {
        return NO_PALETTE;
    }
    let same = palettes.of === palette;
    for (let index = 0; same && index < 256; index++)
    {
        same = palettes.from[index] === (palette[index] ?? 0);
    }
    if (!same)
    {
        for (let index = 0; index < 256; index++)
        {
            const entry = palette[index] ?? 0;
            palettes.from[index] = entry;
            palettes.words[index] = (0xff000000 | ((entry & 0xff) << 16) | (entry & 0xff00)
                | ((entry >>> 16) & 0xff)) >>> 0;
        }
        palettes.of = palette;
    }
    return palettes.words;
};

/** @param {ArrayBufferLike} buffer */
const words32Of = buffer=>{
    if (views.in32Of !== buffer)
    {
        views.in32Of = buffer;
        views.in32 = new Uint32Array(buffer, 0, Math.floor(buffer.byteLength / 4));
    }
    return views.in32;
};
/** @param {ArrayBufferLike} buffer */
const words16Of = buffer=>{
    if (views.in16Of !== buffer)
    {
        views.in16Of = buffer;
        views.in16 = new Uint16Array(buffer, 0, Math.floor(buffer.byteLength / 2));
    }
    return views.in16;
};
/** @param {ArrayBufferLike} buffer */
const gathered16Of = buffer=>{
    if (views.gathered16Of !== buffer)
    {
        views.gathered16Of = buffer;
        views.gathered16 = new Uint16Array(buffer, 0, Math.floor(buffer.byteLength / 2));
    }
    return views.gathered16;
};

/**
 * `expandRow` over words: four bytes of the target at a time, read from the
 * row by its own width. The platforms this runs on are little-endian, which
 * is what makes a B, G, R, A word and a guest pixel the same bytes.
 *
 * @param {Uint8Array} row @param {number} width @param {number} bitCount
 * @param {number[] | null} palette @param {Uint8Array} out
 * @param {number} inAt  the row's first byte, in its buffer
 * @param {number} toAt  the target's first word, in its buffer
 */
function expandWords(row, width, bitCount, palette, out, inAt, toAt){
    if (views.outOf !== out.buffer)
    {
        views.outOf = out.buffer;
        views.out = new Uint32Array(out.buffer, 0, Math.floor(out.buffer.byteLength / 4));
    }
    const target = views.out;
    if (bitCount === 32)
    {
        const source = row.buffer === out.buffer ? target : words32Of(row.buffer);
        const from = inAt >>> 2;
        for (let x = 0; x < width; x++)
        {
            target[toAt + x] = (source[from + x] | 0xff000000) >>> 0;
        }
        return;
    }
    if (bitCount === 16)
    {
        if (wide565.length === 0)
        {
            wide565 = new Uint32Array(0x10000);
            for (let word = 0; word < 0x10000; word++)
            {
                wide565[word] = (0xff000000 | (five(word >>> 11) << 16)
                    | (six((word >>> 5) & 0x3f) << 8) | five(word & 0x1f)) >>> 0;
            }
        }
        const source = row.buffer === out.buffer ? gathered16Of(out.buffer)
            : words16Of(row.buffer);
        const from = inAt >>> 1;
        for (let x = 0; x < width; x++)
        {
            target[toAt + x] = wide565[source[from + x]];
        }
        return;
    }
    const words = paletteWords(palette);
    const from = inAt - row.byteOffset;
    for (let x = 0; x < width; x++)
    {
        target[toAt + x] = words[row[from + x]];
    }
}

/**
 * One row of a surface, as B, G, R, A bytes.
 *
 * A PALETTEENTRY is the bytes red, green, blue, flags in that order, so a
 * little-endian dword of one has red in its low byte -- the opposite of a
 * pixel. A 16-bit pixel is 5-6-5, the format DirectDraw sets a 16-bit mode
 * as. Both are written out here rather than shared with the drawing APIs'
 * converters because the destination order is this file's own fact.
 *
 * @param {Uint8Array} row      The row's bytes from guest memory.
 * @param {number} width
 * @param {number} bitCount
 * @param {number[] | null} palette
 * @param {Uint8Array} out      `width * 4` bytes.
 * @param {number} [rowAt]      Where the row starts in `row`, and the pixels in
 * @param {number} [outAt]      `out`: a surface is read and written a row at a
 *     time without a view made for every row.
 */
export function expandRow(row, width, bitCount, palette, out, rowAt = 0, outAt = 0){
    const inAt = row.byteOffset + rowAt;
    const toAt = out.byteOffset + outAt;
    if (toAt % 4 === 0 && (bitCount === 8 || inAt % (bitCount >>> 3) === 0)
        && (bitCount === 8 || bitCount === 16 || bitCount === 32))
    {
        expandWords(row, width, bitCount, palette, out, inAt, toAt >>> 2);
        return;
    }
    if (bitCount === 32)
    {
        for (let x = 0; x < width; x++)
        {
            const from = rowAt + x * 4;
            const at = outAt + x * 4;
            out[at] = row[from];
            out[at + 1] = row[from + 1];
            out[at + 2] = row[from + 2];
            out[at + 3] = 0xff;
        }
        return;
    }
    if (bitCount === 16)
    {
        for (let x = 0; x < width; x++)
        {
            const word = row[rowAt + x * 2] | (row[rowAt + x * 2 + 1] << 8);
            const at = outAt + x * 4;
            out[at] = five(word & 0x1f);
            out[at + 1] = six((word >>> 5) & 0x3f);
            out[at + 2] = five(word >>> 11);
            out[at + 3] = 0xff;
        }
        return;
    }
    if (bitCount === 8)
    {
        for (let x = 0; x < width; x++)
        {
            const entry = palette ? (palette[row[rowAt + x]] ?? 0) : 0;
            const at = outAt + x * 4;
            out[at] = (entry >>> 16) & 0xff;
            out[at + 1] = (entry >>> 8) & 0xff;
            out[at + 2] = entry & 0xff;
            out[at + 3] = 0xff;
        }
        return;
    }
    throw new Error(`A ${bitCount}-bit surface cannot be presented`);
}

/**
 * @param {Object} options
 * @param {any} [options.device]   The GPU device, for the canvas copy.
 * @param {any} [options.queue]    Its queue, for the same.
 * @param {any} [options.screen]   The canvas's WebGPU context, configured once.
 * @param {any} [options.canvas]   The canvas itself, resized to the frame; the
 *     context's own canvas is used when this is absent.
 * @param {() => any} [options.backend]
 *        The process's backend, or `attach` supplies it later. Reached on the
 *        first present rather than at construction, so a build that never
 *        shows a DirectDraw surface never builds a GPU.
 * @param {FoldRuns} [options.foldRuns]
 *        The process's memory where it lies, in pieces, which a present reads its surface by.
 * @param {(flush: () => void) => void} [options.schedule]
 *        When to flush a burst. A microtask by default; a test passes its own.
 * @param {() => number} [options.now]  Monotonic milliseconds, for the pacer and
 *     for the record of each presented frame.
 * @param {number} [options.maxFps]     Frames a second the pacer may deliver.
 * @param {(payload: any) => void} [options.onFrame]
 *        A frame reached the canvas, the first or after a resize.
 * @param {(record: any) => void} [options.onPresented]
 *        Every canvas copy, for the host's own history of them.
 * @param {{ tick: (at: number) => void }} [options.frameClock]
 *        Ticked at every canvas copy (`host/frame-clock.js`), for a page's fps meter.
 * @param {(payload: any) => void} [options.onPresentFailed]
 * @param {(frame: any) => void} [options.presentTo]
 *        Where a frame goes in a build with no canvas: the caller's own sink,
 *        for a test harness that reads a frame back.
 * @param {number} [options.maxFrameLatency]
 *        The frames the device may still be working on when a presenting call
 *        answers; three by default, zero for no bound (see `latency.js`). One
 *        count for the run, as there is one queue.
 * @param {() => import('./device-answers.js').Asks | null} [options.frameEnds]  counts them owed
 * @param {() => import('./compose.js').WindowOrder} [options.windows]
 *        The run's top-level windows, the topmost first, each with its process
 *        (`user32/manager.js`): with them, the newest frame of each process is
 *        kept, and while more than one process has a window showing the screen
 *        is composed of their pictures by window (`compose.js`).
 * @param {() => number | null} [options.foreground]
 *        The process of the run's foreground window, whose picture is the screen
 *        under the windows.
 * @param {{ send: (frame: { pixels: Uint8Array, width: number, height: number,
 *     bytesPerRow: number, format: string, source?: number }) => void,
 *     bytes: (length: number) => Uint8Array | null,
 *     figures?: () => Record<string, number>, screen?: any,
 *     veil?: ReturnType<typeof createRunScreen>['veil'], unveil?: (source: number) => void }}
 *     [options.display]
 *        Where a process in a worker of its own sends a surface's picture, in
 *        the bytes an upload would carry, written into memory held in the
 *        run's cache (`bytes`; null for no room, the frame counted `unsent`;
 *        `sendFrames`); `screen`, the run's where another thread has it
 *        (`remote/screen-there.js`), as `createRunScreen` answers it; `veil` and `unveil`,
 *        its windows over its GPU's picture handed on to that screen.
 * @param {(name: string) => import('../../../cache/scratch.js').Scratch} [options.scratches]
 *        Memory the presenter keeps between frames, held in the run's cache:
 *        where a surface in guest memory is converted on its way up. Required unless
 *        `display` is given.
 */
export function createPresenter(options = {}){
    const gpu = options.device ?? null;
    const queue = options.queue ?? null;
    const now = options.now ?? (()=>performance.now());
    const { display } = options;
    /** @type {ReturnType<typeof createRunScreen>} */
    const screen = display?.screen ?? createRunScreen(options);
    // The cap belongs here rather than anywhere further in: this is the one
    // place that decides when a frame is delivered, and a frame delivered
    // faster than a display can show it is work nobody sees. A caller without
    // both a clock and a scheduler gets a microtask, which is what a headless
    // build and the unit tests use.
    const maxFps = options.maxFps ?? 60;
    const pacer = options.schedule && options.now
        ? createPacer({
            now,
            schedule: options.schedule,
            minIntervalMs: maxFps > 0 ? 1000 / maxFps : 0,
            targetFps: maxFps > 0 ? maxFps : undefined,
        })
        : null;
    // Every presenting call of every machine counts against one bound: the
    // frames are all on the one queue.
    const latency = createFrameLatency({
        queue, limit: options.maxFrameLatency, device: gpu, now,
        ends: options.frameEnds,
    });
    // The presenter still coalesces a burst of blits onto one flush; the pacer
    // only decides when that flush happens.
    const schedule = pacer
        ? (/** @type {() => void} */ flush)=>pacer.request(flush)
        : (options.schedule ?? (flush=>queueMicrotask(flush)));

    /**
     * What one machine brought: its backend, its address space, and the
     * addresses whose picture its GPU owns. The graphics layer attaches its
     * own on every lifetime, because a machine has an address space and a
     * backend of its own and the presenter has neither -- and a machine goes
     * while the presenter stays: a child started beside its parent ends and
     * the parent draws on, a process is replaced. So each attachment is kept
     * apart, a surface is read through the one that presented it, and one
     * that has gone is never reached again.
     *
     * @typedef {{ backend: (() => any) | null,
     *     foldRuns: FoldRuns,
     *     claims: Map<number, () => unknown>, live: boolean, source?: number,
     *     texture?: any }} Attachment  `texture`: what its guest surfaces are uploaded into,
     *     its own backend's and gone with it
     */
    /** @type {Attachment[]} the construction's own first, the newest last */
    const attachments = [{
        backend: options.backend ?? null,
        foldRuns: options.foldRuns ?? ((_address, _length, _take, seed)=>seed),
        claims: new Map(),
        live: true,
    }];
    const newest = ()=>attachments[attachments.length - 1];

    /** @type {Picture | null} What to show at the next flush. */
    let pending = null;
    /** @type {Attachment | null} Whose addresses the picture names. */
    let pendingFrom = null;
    /**
     * Settled when the pending burst's frame is on the queue, for a flip that
     * counts it as a frame queued; made only when one asks.
     *
     * @type {{ promise: Promise<unknown>, settle: (value: unknown) => void } | null}
     */
    let burst = null;
    /**
     * Where a surface is converted on its way up, kept from frame to frame:
     * the upload copies it before it returns.
     */
    // A presenter that sends bytes to the thread with the GPU (`options.display`) converts nothing.
    const { scratches } = options;
    if (!display && !scratches)
    {
        throw new TypeError('a presenter is handed its scratches in the run cache');
    }
    const converted = scratches ? scratches('present/converted') : null;
    const counters = {
        presents: 0, uploads: 0, bytes: 0, shownByOwner: 0, dropped: 0, unsent: 0,
    };
    /** The address of the surface last handed over: which picture is on show. */
    let lastBuffer = 0;
    /** @type {Record<string, number>} pictures uploaded from guest memory, by whose machine */
    const uploadsFrom = {};
    /** @type {string[]} */
    const failures = [];
    let disposed = false;

    /**
     * The ramps set, by who set them, oldest first: the latest is the one
     * shown, and taking it back shows the one before -- as a device that
     * goes gives the display back the ramp it had.
     *
     * @type {Map<any, { red: Uint16Array, green: Uint16Array, blue: Uint16Array }>}
     */
    const ramps = new Map();
    const tellRamp = ()=>{
        screen.ramp([...ramps.values()].at(-1) ?? null);
    };

    /** @param {any} using @param {Attachment} from @param {PresentableSurface} surface */
    const textureFor = (using, from, surface)=>{
        const held = from.texture;
        if (!held || held.width !== surface.width || held.height !== surface.height)
        {
            if (held)
            {
                using.destroySurface(held);
            }
            const usage = using.TextureUsage;
            from.texture = using.createSurface({
                width: surface.width,
                height: surface.height,
                format: FORMAT,
                label: 'ddraw-primary',
                usage: usage.RENDER_ATTACHMENT | usage.TEXTURE_BINDING | usage.COPY_SRC
                    | usage.COPY_DST,
            });
        }
        return from.texture;
    };

    /** The surface being converted, what its rows go into, and their lengths. */
    const converting = { surface: /** @type {PresentableSurface | null} */ (null),
        out: /** @type {Uint8Array} */ (new Uint8Array(0)), rowBytes: 0, guestRow: 0 };
    /**
     * The rows of a piece of it. One that lies in the piece whole is read there; one cut
     * between pieces is gathered at the end of its own row of `out`, where expanding it from
     * the left never reaches a pixel not read yet.
     *
     * @type {(state: typeof converting, offset: number, bytes: Uint8Array, from?: number,
     *     length?: number) => typeof converting}
     */
    const convertPiece = (state, offset, bytes, from = 0, length = bytes.length)=>{
        const { out, rowBytes, guestRow } = state;
        const { width, height, pitch, bitCount, palette }
            = /** @type {PresentableSurface} */ (state.surface);
        const end = offset + length;
        for (let y = Math.floor(offset / pitch); y < height && y * pitch < end; y++)
        {
            const begins = y * pitch;
            const low = Math.max(begins, offset), high = Math.min(begins + guestRow, end);
            if (high - low === guestRow)
            {
                expandRow(bytes, width, bitCount, palette, out, from + begins - offset,
                    y * rowBytes);
            }
            else if (high > low)
            {
                const gathered = (y + 1) * rowBytes - guestRow;
                for (let at = low; at < high; at++)
                {
                    out[gathered + at - begins] = bytes[from + at - offset];
                }
                if (high === begins + guestRow)
                {
                    expandRow(out, width, bitCount, palette, out, gathered, y * rowBytes);
                }
            }
        }
        return state;
    };
    /**
     * A surface's picture as an upload carries it, into `out`: its rows by the pitch, which may
     * be wider than the pixels, read where they lie, piece by piece, as frames apart in the
     * RAM would make one view of the whole a copy of it at every present.
     *
     * @param {Attachment} from @param {PresentableSurface} surface @param {Uint8Array} out
     */
    const convert = (from, surface, out)=>{
        if (surface.height <= 0)
        {
            return;
        }
        converting.surface = surface;
        converting.out = out;
        converting.rowBytes = surface.width * 4;
        converting.guestRow = surface.width * (surface.bitCount >>> 3);
        from.foldRuns(surface.buffer, (surface.height - 1) * surface.pitch
            + converting.guestRow, convertPiece, converting);
    };

    const flush = ()=>{
        const shown = burst;
        burst = null;
        /** @type {unknown} */
        let submitted;
        try
        {
            submitted = flushPending();
        }
        finally
        {
            shown?.settle(submitted);
        }
    };

    /**
     * @returns {unknown} what settles once the frame is on the queue, when it
     *     is not yet: the promise an owner answers with
     */
    const flushPending = ()=>{
        const surface = pending;
        const from = pendingFrom;
        pending = null;
        pendingFrom = null;
        if (surface === null || !from)
        {
            return undefined;
        }
        if (!from.live)
        {
            // Presented by a machine that has gone since: the address named a
            // place in its address space, which went with it.
            counters.dropped++;
            return undefined;
        }
        if (typeof surface === 'number')
        {
            counters.shownByOwner++;
            return undefined;
        }
        surface.prepare?.();
        const owner = from.claims.get(surface.buffer);
        if (owner)
        {
            counters.shownByOwner++;
            return owner();
        }
        if (display)
        {
            const pixels = display.bytes(surface.width * 4 * surface.height);
            if (pixels === null)
            {
                counters.unsent++;
                return undefined;
            }
            convert(from, surface, pixels);
            counters.uploads++;
            counters.bytes += pixels.byteLength;
            display.send({ pixels, width: surface.width, height: surface.height,
                bytesPerRow: surface.width * 4, format: FORMAT, source: from.source });
            return undefined;
        }
        let using;
        try
        {
            const accessor = from.backend;
            if (!accessor)
            {
                throw new Error('graphics: no process backend was attached to the presenter');
            }
            using = accessor();
        }
        catch (e){
            // No GPU in this build: the change is noted and nothing is shown,
            // which is the degraded mode rather than a failed frame.
            if (failures.length < 16)
            {
                failures.push(e instanceof Error ? e.message : String(e));
            }
            return undefined;
        }
        const target = textureFor(using, from, surface);
        // The screen counts a picture by what it holds, not by its texture's name.
        target.holds = surface.label ?? 'guest bytes';
        const needed = surface.width * 4 * surface.height;
        const pixels = /** @type {NonNullable<typeof converted>} */ (converted).bytes(needed);
        convert(from, surface, pixels);
        using.uploadTexture({
            texture: target.texture,
            format: FORMAT,
            width: surface.width,
            height: surface.height,
            data: pixels,
        });
        counters.uploads++;
        counters.bytes += needed;
        const by = from.source === undefined ? 'unnamed' : String(from.source);
        uploadsFrom[by] = (uploadsFrom[by] ?? 0) + 1;
        // Nothing recorded rides on it: the cuts the renderers made are
        // counted by their own frames.
        const frame = using.beginFrame({ cut: null });
        frame.present(target);
        frame.end();
        return undefined;
    };

    /**
     * What settles once the frame the pending burst makes is on the queue,
     * or null when nothing is pending: every present of the burst is one
     * frame.
     *
     * @returns {Promise<unknown> | null}
     */
    const flushed = ()=>{
        if (pending === null)
        {
            return null;
        }
        if (!burst)
        {
            /** @type {(value: unknown) => void} */
            let settle = ()=>{};
            const promise = new Promise(resolve=>{
                settle = resolve;
            });
            burst = { promise, settle };
        }
        return burst.promise;
    };

    /**
     * What one machine does with the presenter: present a surface of its own
     * address space, and say which of its addresses its GPU owns.
     *
     * @param {Attachment} [machine]  Without one, follow the newest attachment.
     */
    const machineView = machine=>({
        /**
         * The primary surface may have changed. Nothing travels yet: the
         * burst this call is part of is flushed once, afterwards.
         *
         * @param {Picture} surface
         */
        present(surface){
            counters.presents++;
            lastBuffer = typeof surface === 'number' ? surface : surface.buffer;
            const first = pending === null;
            pending = surface;
            pendingFrom = machine ?? newest();
            if (first)
            {
                schedule(flush);
            }
        },

        /** Shows whatever is pending now, rather than after the burst. */
        flush,

        flushed,

        /**
         * A presenting call of this machine queued a frame; see `latency.js`.
         * The bound is the run's, as the queue is.
         */
        queued: latency.queued,

        /**
         * A GPU owns the picture at this address. Presenting the address
         * calls `owner` instead of reading guest memory, until released; what
         * it answers, when a promise, settles once its frame is on the queue.
         *
         * @param {number} buffer @param {() => unknown} owner
         */
        claim(buffer, owner){
            (machine ?? newest()).claims.set(buffer >>> 0, owner);
        },

        /** @param {number} buffer */
        release(buffer){
            (machine ?? newest()).claims.delete(buffer >>> 0);
        },

        /** Whether a GPU owns the picture at this address. @param {number} buffer */
        isClaimed: (/** @type {number} */ buffer)=>(machine ?? newest()).claims.has(buffer >>> 0),

        /**
         * This machine's windows over its own picture while a GPU's frame of
         * it has the screen: `desktop` the screen it composed, in its memory,
         * and `rects` where those windows are, inside it: their pixels are read
         * and no others. Null or no rects lifts it. The screen is shown again
         * at once: a program stopped in a message box draws no frame to carry
         * it. Nothing without a GPU here or a process to lay it over, where
         * frames are no textures to lay it on.
         *
         * @param {PresentableSurface | null} desktop
         * @param {{ left: number, top: number, right: number, bottom: number }[]} [rects]
         */
        overlay(desktop, rects){
            const from = machine ?? newest();
            // A process in a worker of its own hands them on with its pictures.
            const lays = display?.veil ? /** @type {Pick<typeof screen, 'veil' | 'unveil'>} */ (
                display) : screen;
            if (from.source === undefined || lays === screen && !screen.keeps)
            {
                return;
            }
            const source = from.source >>> 0;
            if (!desktop || !rects?.length)
            {
                lays.unveil(source);
                return;
            }
            const { width, height, pitch, bitCount } = desktop;
            const needed = rects.reduce((sum, rect)=>sum + rectBytes(rect), 0);
            const bytes = display ? display.bytes(needed)
                : /** @type {NonNullable<typeof converted>} */ (converted).bytes(needed);
            if (bytes === null)
            {
                counters.unsent++;
                return;
            }
            let at = 0;
            for (const rect of rects)
            {
                const length = rectBytes(rect);
                // A rectangle of a surface is one: its first pixel, its size, the same pitch.
                convert(from, { ...desktop, width: rect.right - rect.left,
                    height: rect.bottom - rect.top,
                    buffer: desktop.buffer + rect.top * pitch + rect.left * (bitCount >>> 3) },
                bytes.subarray(at, at + length));
                at += length;
            }
            lays.veil(source, { width, height }, rects, bytes);
        },
    });

    return {
        /**
         * This process's backend and memory. Called by the graphics layer when
         * it is assembled, once per machine: the presenter is the run's, the
         * address space and the GPU resources it draws into are not.
         *
         * Answers the machine's own view, through which it presents and
         * claims; `detach` ends it. A surface it presented and that was not
         * shown yet is dropped then rather than read, and the addresses it
         * claimed are no longer its GPU's.
         *
         * @param {{ backend: () => any, foldRuns: FoldRuns, source?: number }} deps
         *     `source`, the machine's process, counts its uploads
         */
        attach({ backend: accessor, foldRuns, source }){
            /** @type {Attachment} */
            const own = { backend: accessor, foldRuns, claims: new Map(), live: true, source };
            attachments.push(own);
            return {
                ...machineView(own),
                detach(){
                    own.live = false;
                    own.claims.clear();
                    const at = attachments.indexOf(own);
                    if (at >= 0)
                    {
                        attachments.splice(at, 1);
                    }
                },
            };
        },

        ...machineView(),

        /** The canvas copy, used as the backend's `presentTo`. @param {any} frame */
        show: screen.show,

        forget: screen.forget,

        uploadLayer: screen.uploadLayer,

        veil: screen.veil,

        unveil: screen.unveil,

        /**
         * The gamma ramp frames are shown through, set by `owner`: the
         * display's own through GDI, a full-screen device's, a DirectDraw
         * primary's. The latest set is in effect; null takes an owner's ramp
         * back, and the one set before it is in effect again.
         *
         * @param {any} owner  Whoever sets it; setting again replaces its own.
         * @param {GammaRamp | null} ramp
         */
        setGammaRamp(owner, ramp){
            ramps.delete(owner);
            if (ramp)
            {
                ramps.set(owner, {
                    red: Uint16Array.from(ramp.red), green: Uint16Array.from(ramp.green),
                    blue: Uint16Array.from(ramp.blue),
                });
            }
            tellRamp();
        },

        /**
         * @returns {{ red: Uint16Array, green: Uint16Array, blue: Uint16Array } | null}
         *     the ramp in effect, or null when none was set
         */
        gammaRamp(){
            const latest = [...ramps.values()].at(-1);
            return latest
                ? { red: latest.red.slice(), green: latest.green.slice(),
                    blue: latest.blue.slice() }
                : null;
        },

        /**
         * Whether a ramp reaches the picture: it is applied on the way to the
         * canvas, so a presenter with none -- a headless build handing frames
         * to a caller's sink -- shows every frame as it was drawn.
         */
        appliesGamma: ()=>screen.appliesGamma,

        /** The delivery rhythm, when the assembling caller gave a clock and a schedule. */
        pacing: ()=>pacer ? pacer.diagnostics() : null,

        presented: screen.presented,

        shown: screen.shown,

        diagnostics(){
            const { composes, ...onScreen } = screen.figures();
            return {
                ...counters,
                ...onScreen,
                uploadsFrom: { ...uploadsFrom },
                composes,
                lastBuffer,
                pending: pending !== null,
                claimed: attachments.reduce((sum, attached)=>sum + attached.claims.size, 0),
                attached: attachments.length - 1,
                failures: [...failures],
                latency: latency.diagnostics(),
                sent: options.display?.figures?.() ?? null,
                disposed,
            };
        },

        /**
         * Releases what belongs to the run. Called when the whole run is over,
         * never per machine: the process that replaces this one draws into the
         * same canvas.
         */
        dispose(){
            disposed = true;
            screen.dispose();
            converted?.release();
            pending = null;
            pendingFrom = null;
            burst?.settle(undefined);
            burst = null;
            latency.close();
            for (const attached of attachments)
            {
                attached.claims.clear();
            }
            ramps.clear();
        },
    };
}
