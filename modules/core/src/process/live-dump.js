/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A running program's frames taken apart while it runs: written down by the
 * graphics worker on asking, picked out, frozen on screen - for a person
 * looking at what it draws (`app.debug`).
 */

/**
 * A running program's frames written down on asking, by the devices the
 * graphics worker plays: `dumpFrames(n)` has the next n frames with draws
 * written down, every draw with its shaders, stages and state, and
 * `dumped()` is the last of them as the worker sent it -- from the device
 * that drew it, which a diagnostics table read a report later need not be.
 *
 * @param {import('../layers/graphics/remote/connect.js').WorkerLink | null} [worker]
 * @param {{ pause: () => void, resume: () => void, paused: () => boolean }} [control]
 */
export function liveDumpOf(worker, control){
    /** @type {{ lines: string[], frame: number } | null} */
    let last = null;
    let frozen = false;
    let ownsPause = false;
    // A pause someone else holds stays theirs.
    const release = ()=>{
        if (!frozen && ownsPause)
        {
            ownsPause = false;
            control?.resume();
        }
    };
    /** @type {Map<string, any>} */
    const shots = new Map();
    const listen = ()=>{
        if (!worker || worker.handlers.debug === events)
        {
            return;
        }
        worker.handlers.debug = events;
    };
    const events = {
        /** @param {string[]} lines @param {number} frame */
        dumped(lines, frame){
            last = { lines, frame };
        },
        /** @param {string} id @param {any} shot */
        snapped(id, shot){
            shots.set(id, { width: shot.width, height: shot.height, format: shot.format,
                data: shot.data, info: shot.info ?? null });
        },
    };
    /** @param {Record<string, unknown>} fields @returns {Promise<any>} */
    const request = async fields=>{
        if (!worker)
        {
            throw new Error('this run draws without a graphics worker');
        }
        return worker.link.call('graphics', 'debug', [fields]);
    };
    /** @param {number} [frames] */
    const dumpFrames = async(frames = 1)=>{
        listen();
        await request({ dumpFrames: frames }); // cold: a person asks
        return frames;
    };
    return {
        dumpFrames,
        /**
         * The graphics worker's capture of what it is sent (a worker opened
         * with `capture`, `remote/capture.js`) keeps `frames` more presents
         * from now and ends: the frames `tools/read/graphics-replay.mjs` measures.
         *
         * @param {number} [frames]
         */
        captureFrames: async(frames = 300)=>{
            await request({ captureFrames: frames }); // cold: a person asks
            return frames;
        },
        /**
         * The capture ended, all of it out, and what it counted; null when the
         * worker was opened without one.
         *
         * @returns {Promise<{ counts: any }>}
         */
        captured: ()=>{
            if (!worker)
            {
                return Promise.reject(
                    new Error('captured: this run draws without a graphics worker'));
            }
            return request({ captured: true });
        },
        /**
         * The pipelines this run asked for, as `graphics.pipelines` of another machine's first
         * run takes them: by hashes of the shaders' bytecode and what was drawn with them, and
         * nothing of the program's. Null before there is a device.
         *
         * @returns {Promise<Uint8Array | null>}
         */
        pipelines: ()=>request({ pipelines: true }),
        /**
         * The figures of every OpenGL renderer the graphics worker plays, its frames
         * written down (`dumpEvery`) among them, and the digests of the texels its
         * contexts were handed (`compressed`, `images`); nothing without a worker.
         *
         * @returns {Promise<{ devices: any[], compressed: string | null,
         *     compressedList: string[], pixelList: string[], images: string[] }>}
         */
        devices: ()=>(worker ? request({ devices: true }) : Promise.resolve({ devices: [],
            compressed: null, compressedList: [], pixelList: [], images: [] })),
        /**
         * A texture as the GPU holds it at the end of the next frame -- `t4414`
         * as a frame dump names it, its top level, in its GPU format -- for
         * `snapped` to hand over: what an intermediate target or a shadow
         * map holds, which a dump of the draws cannot show.
         *
         * @param {string} id
         */
        snapshot: async id=>{
            listen();
            shots.delete(String(id));
            await request({ snapshot: String(id) }); // cold: a person asks
            return String(id);
        },
        /**
         * The texture `snapshot` asked for, once the frame has read it: its size,
         * GPU format and texels, or null until then.
         *
         * @param {string} id
         */
        snapped: id=>shots.get(String(id)) ?? null,
        /**
         * How the worker's devices take buffer locks from now on: '' as the
         * program asked, 'rename' renaming at every one.
         *
         * @param {string} [mode]
         */
        bufferLocks: async(mode = '')=>{
            await request({ bufferLocks: mode }); // cold: a person asks
            return mode;
        },
        /**
         * Drops every draw that samples one of these textures from now on --
         * `t12,t40` as a frame dump names them, '' none -- so two frames
         * differ by those draws and nothing else.
         *
         * @param {string} [ids]
         */
        skipTexture: async(ids = '')=>{
            await request({ skipTexture: ids }); // cold: a person asks
            return ids;
        },
        /**
         * Drops every draw made with one of these shaders from now on --
         * `vs12,ps40` as a frame dump names them, '' none: the effect one
         * shader paints, found by taking it away.
         *
         * @param {string} [ids]
         */
        /**
         * Significant digits a frame dump writes constants with from now on
         * (4, up to 9 -- every digit a float holds).
         *
         * @param {number} [digits]
         */
        dumpDigits: async(digits = 4)=>{
            await request({ dumpDigits: digits }); // cold: a person asks
            return digits;
        },
        /**
         * Does sRGB reads and writes (D3DSAMP_SRGBTEXTURE, D3DRS_SRGBWRITEENABLE),
         * or with false reads and writes every texel as stored from the next draw.
         *
         * @param {boolean} [on]
         */
        srgb: async(on = true)=>{
            await request({ srgb: on }); // cold: a person asks
            return on;
        },
        skipShader: async(ids = '')=>{
            await request({ skipShader: ids }); // cold: a person asks
            return ids;
        },
        /**
         * Keeps the first `count` texture stages of every fixed-function draw
         * from now on, the rest as if disabled, -1 all: the cost or the look a
         * stage adds, found by taking it away -- the stages have no shader of
         * the program's for `skipShader` to name.
         *
         * @param {number} [count]
         */
        /**
         * Adds to every frame dump from now on a line for each of these
         * textures -- `t642` as a dump names it, '' none -- with what its top
         * level holds in guest memory: least, most, mean and the share zero.
         *
         * @param {string} [ids]
         */
        textureStats: async(ids = '')=>{
            await request({ textureStats: ids }); // cold: a person asks
            return ids;
        },
        stageLimit: async(count = -1)=>{
            await request({ stageLimit: count }); // cold: a person asks
            return count;
        },
        /**
         * Keeps the first `count` draws of every frame from now on and drops
         * the rest, -1 none dropped: halving it finds the draw that painted a
         * part of the picture, numbered as a frame dump numbers them.
         *
         * @param {number} [count]
         */
        maxDraws: async(count = -1)=>{
            await request({ maxDraws: count }); // cold: a person asks
            return count;
        },
        /**
         * How the worker's devices answer occlusion counts from now on: ''
         * as counted, 'visible' as if every sample passed -- what a program
         * culls by its counts shows up.
         *
         * @param {string} [mode]
         */
        occlusion: async(mode = '')=>{
            await request({ occlusion: mode }); // cold: a person asks
            return mode;
        },
        /**
         * Leaves out a part of the GPU's work from now on, '' none of it: what the frame time
         * loses is what that part costs (`remote/divide-draws.js` has the names). Refused where the
         * build has no such switch.
         *
         * @param {string} [name]
         */
        divide: async(name = '')=>{
            await request({ divide: name }); // cold: a person asks
            return name;
        },
        dumped: ()=>last,
        /**
         * Shows the last frame again and again, the program paused, so a cut
         * (`maxDraws`) is seen on a picture that holds still; false stops it.
         * A running program is paused here and resumed by `freeze(false)`: a
         * program left running presents new frames, and the frame shown again
         * becomes each new one, so a switch is never seen on one picture. A
         * pause someone else holds stays theirs.
         *
         * @param {boolean} [on]
         */
        freeze: async(on = true)=>{
            listen();
            if (on && control && !control.paused())
            {
                control.pause();
                ownsPause = true;
            }
            frozen = on;
            try
            {
                await request({ freeze: on }); // cold: a person asks
            }
            catch (e){
                frozen = false;
                throw e;
            }
            finally
            {
                release();
            }
            return on;
        },
        /**
         * A shader the program drew with, by the id a dump names it ('ps585',
         * 'vs31'): its bytecode and every WGSL translation made of it, or null
         * when nothing drew with it yet.
         *
         * @param {string} id
         * @returns {Promise<{ tokens: number[], translations: { tag: string, wgsl: string,
         *     error: string | null }[] } | null>}
         */
        shader: id=>(worker ? request({ shader: id })
            : Promise.reject(new Error('shader: this run draws without a graphics worker'))),
        /**
         * Which draws painted a place of the picture, in their order: one frame is taken apart as
         * the program draws it, so it has to be running. A target of another size is read at the
         * same share of its width and height. The centre by default.
         *
         * @param {number} [x] @param {number} [y]  the shown frame's pixels
         * @returns {ReturnType<ReturnType<typeof
         *     import('../layers/graphics/remote/pick-draws.js').pickDraws>['pick']>}
         */
        pick: async(x, y)=>{
            if (control?.paused())
            {
                throw new Error('pick: the program is paused, and its next frame is what is read');
            }
            return request({ pick: { x, y } });
        },
    };
}
