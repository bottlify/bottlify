/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page's canvas shown by pictures sent to it, where a canvas whose control went to a worker
 * costs too much. Safari keeps eighteen surfaces the size of the screen for one of those, 158 MB
 * at 1920x1200, and four for a canvas given each frame as an ImageBitmap
 * (`tools/run/webkit-probe/frame-shown.html`, a Mac, 2026-12-31). The canvas stays the page's; the
 * engine has a canvas of its own and a port, and draws and shows as it does on any other.
 */

/** @typedef {{ postMessage: (message: any, moved?: any[]) => void, onmessage: any }} Port */

/** Of a canvas of the engine's, where its pictures go: the thread's that has the canvas now.
 * @type {WeakMap<object, Port>} */
const ports = new WeakMap();

/**
 * On the page: a canvas for the engine in place of this one, which shows what is drawn there.
 * Null where the browser will not, and the canvas is given as it is.
 *
 * @param {any} canvas @returns {{ canvas: any, port: any } | null}
 */
export function installBitmaps(canvas){
    if (typeof OffscreenCanvas !== 'function' || typeof ImageBitmapRenderingContext !== 'function'
        || typeof canvas?.getContext !== 'function')
    {
        return null;
    }
    // Asked for with the first picture: till then the engine may want the canvas itself, which
    // the browser does not give once it has a context.
    /** @type {any} */
    let shows = null;
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data: bitmap })=>{
        if (bitmap === WANTS_CANVAS)
        {
            const itself = shows ? null : canvas.transferControlToOffscreen?.() ?? null;
            port1.postMessage(itself, itself ? [itself] : []);
            return;
        }
        shows ??= canvas.getContext('bitmaprenderer');
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height)
        {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
        }
        // The picture shown before is let go of by this.
        shows.transferFromImageBitmap(bitmap);
        port1.postMessage(0);
    };
    return { canvas: new OffscreenCanvas(canvas.width || 1, canvas.height || 1), port: port2 };
}

/** What the engine asks the page by the port in place of a picture. */
const WANTS_CANVAS = 'canvas';
/** The page's answer is waited for this long: it is busy with a start at the most. Chosen. */
const CANVAS_MS = 10000;

/**
 * A picture taken off a canvas of this thread's own, drawn by the device that will draw: what
 * goes wrong with it, or null. The picture's texels are not looked at.
 *
 * @param {any} canvas  one of the kind to be made @param {any} device
 */
function tryPicture(canvas, device){
    try
    {
        const trial = new canvas.constructor(4, 4);
        const context = trial.getContext('webgpu');
        if (!context)
        {
            return 'a canvas of its own gave no WebGPU context';
        }
        context.configure({ device, format: 'bgra8unorm' });
        const encoder = device.createCommandEncoder();
        encoder.beginRenderPass({ colorAttachments: [{ loadOp: 'clear', storeOp: 'store',
            view: context.getCurrentTexture().createView() }] }).end();
        device.queue.submit([encoder.finish()]);
        const bitmap = trial.transferToImageBitmap();
        const whole = bitmap?.width === 4;
        bitmap?.close();
        context.unconfigure?.();
        return whole ? null : 'the picture taken off a canvas was empty';
    }
    catch (e){
        return e instanceof Error ? e.message : String(e);
    }
}

/**
 * The canvas to draw on, in the thread that has it and before it has a context there: this one,
 * or the page's own where its pictures would go by a port and this browser takes none off a
 * canvas, for the reason in `instead`.
 *
 * @param {any} canvas @param {any} device
 * @returns {Promise<{ canvas: any, instead: string | null }>}
 */
export async function sureCanvas(canvas, device){
    const port = portOf(canvas);
    const instead = port && tryPicture(canvas, device);
    if (!instead)
    {
        return { canvas, instead: null }; // cold: once a start
    }
    // cold: once a start
    const itself = await new Promise(resolve=>{
        const late = setTimeout(resolve, CANVAS_MS, null);
        port.onmessage = (/** @type {any} */ { data })=>{
            clearTimeout(late);
            resolve(data);
        };
        port.postMessage(WANTS_CANVAS);
    });
    port.onmessage = null;
    if (!itself)
    {
        throw new Error(`no picture can be shown: ${instead}, and the page kept its canvas`);
    }
    return { canvas: itself, instead }; // cold: once a start
}

/** What is drawn on a canvas here goes to the page by a port. @param {any} canvas @param {any} port */
export function goesBy(canvas, port){
    ports.set(canvas, port);
}

/** The port of a canvas about to be given to another thread, to go with it. @param {any} canvas */
export const portOf = canvas=>ports.get(canvas) ?? null;

/**
 * How the pictures of a canvas are handed over, or null where the canvas is the page's own. One
 * at a time: while the page has not taken the last, `ready` answers false and a picture is not
 * drawn, and `again` is called once it has, for the newest. A page that is busy so holds one
 * picture and stops nobody.
 *
 * @param {any} canvas @param {() => void} again
 */
export function createHandOver(canvas, again){
    const port = canvas && ports.get(canvas);
    if (!port)
    {
        return null;
    }
    let under = false;
    let owed = false;
    /** The list a bitmap is moved by, one for all of them. @type {any[]} */
    const moved = [null];
    port.onmessage = ()=>{
        under = false;
        if (owed)
        {
            owed = false;
            again();
        }
    };
    return {
        /** Whether the page has taken the last picture. */
        ready(){
            owed ||= under;
            return !under;
        },
        /** What was drawn on the canvas in this task, once its commands are on the queue. */
        give(){
            const bitmap = canvas.transferToImageBitmap();
            if (!bitmap)
            {
                throw new Error('the picture taken off the canvas was empty');
            }
            under = true;
            moved[0] = bitmap;
            port.postMessage(bitmap, moved);
            moved[0] = null;
        },
        /**
         * The run is over: its last picture goes whatever the page has taken. The port outlives it
         * with the canvas, and is to hold nothing of it.
         */
        close(){
            under = false;
            if (owed)
            {
                owed = false;
                again();
            }
            port.onmessage = null;
        },
    };
}
