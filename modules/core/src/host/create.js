/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `createApp`, as the package exports it: a program, its canvas, and the
 * thread it runs on, wired together.
 *
 * The engine itself is `../app.js`; this decides where it runs. In a page it
 * runs in a worker of its own, so that a browser composing frames or
 * collecting garbage on the page's thread never holds the guest, and a click
 * is answered whatever the guest is doing. Where there is no worker to be had
 * -- a test, a headless run -- or where one is asked not to be used, the same
 * engine runs on the calling thread through the same run link, so a
 * consumer holds one controller shape either way: the reads that cross a
 * thread boundary answer with promises in both.
 *
 * A canvas transfers its control once. So the host a canvas was handed to is
 * kept for as long as the canvas is. The canvas is with a graphics worker of
 * the page's (`page-graphics.js`), and the engine's worker ends with its program:
 * what that made, its heap and its compiled code held, the run's whole memory by
 * some of it, is gone with the thread. Where the engine shows the frames itself the
 * canvas is the engine's, and a second program starts in the same worker.
 * Once its program is disposed, a canvas out of the page for `DETACHED_MS`
 * takes its worker with it: a player closed and its canvas dropped kept a
 * whole engine's memory alive. A page that says the canvas is over (`dispose({ canvas: 'over' })`)
 * has it gone at once. Nothing watches while a program runs.
 *
 * cold: once a program
 */

import { deadlineOf } from '@bottlify/cellar';
import { timerAt } from '@bottlify/cellar/advanced';
import { createRemoteApp } from './remote.js';
import { engineName, engineOver } from './engine-life.js';
import { openPageGraphics } from './page-graphics.js';
import { NOT_CARRIED } from '../process/http-module.js';

/** @typedef {ReturnType<typeof openPageGraphics>} PageGraphics */

/**
 * @typedef {import('./messages.js').StartOptions & {
 *     host?: 'worker' | 'thread',
 *     canvas?: any,
 *     container?: any,
 *     transfer?: any[],
 *     workerUrl?: string | URL,
 *     on?: Record<string, (payload: any) => void>,
 * }} CreateAppOptions
 *
 * `host` is where the engine runs: `worker` (the default wherever `Worker`
 * exists) or `thread`, the calling thread. `canvas` is adopted as the
 * viewport; `container` gets a canvas of its own made for it; neither means
 * a run without a display, which is what a headless test wants. `transfer`
 * names buffers in the options to hand over rather than copy. `workerUrl`
 * overrides where the engine's worker is loaded from, for a bundler that
 * moves it.
 */

/**
 * Where a program runs: its worker, or the engine on this thread. `closed` once its canvas left the
 * page and took it; `unwatch` stops the watch on that canvas while no program runs. `ready` settles
 * once an engine may be started; `graphics` has the canvas, or is to; `failed`: its engine did.
 *
 * @typedef {{ worker: any, close: () => void, closed?: boolean, unwatch?: () => void,
 *     ready?: Promise<void>, failed?: boolean, graphics?: PageGraphics | null,
 *     renew?: (canvas: { width: number, height: number }) => void, open?: () => void,
 *     ahead?: () => void, drop?: () => void }} Host
 */

/**
 * The hosts canvases have been handed to, by canvas.
 *
 * @type {WeakMap<object, Host>}
 */
const hosts = new WeakMap();

/**
 * How long a canvas may be out of the page before its host is closed: a page that moves it puts it
 * back within a turn or two, and one that dropped it waits for the memory.
 */
const DETACHED_MS = 1000;

/**
 * How long an engine opened ahead of the next program waits for one: it is loaded by then, which a
 * second program would wait for, and is 11 to 26 MB of the tab meanwhile. Chosen.
 */
const AHEAD_MS = 60_000;

/**
 * Watch only the ancestors of an idle canvas, across shadow roots too.
 * A move may change that path without disconnecting the canvas. While out
 * of the page, watch for reinsertion and arm just one grace period. Check
 * again at expiry in case the new tree belongs to a different document.
 *
 * @param {any} canvas @param {() => void} gone
 * @param {{ wait?: number }} [using]
 * @returns {() => void} stops watching
 */
export function whenDetached(canvas, gone, { wait = DETACHED_MS } = {}){
    if (typeof canvas?.isConnected !== 'boolean')
    {
        return ()=>{};
    }
    const Observer = canvas.ownerDocument?.defaultView?.MutationObserver
        ?? globalThis.MutationObserver;
    /** @type {ReturnType<typeof timerAt> | null} */
    let deadline = null;
    let stopped = false;
    const stop = ()=>{
        stopped = true;
        observer?.disconnect();
        deadline?.clear();
        deadline = null;
    };
    const changed = ()=>{
        if (stopped)
        {
            return;
        }
        if (canvas.isConnected)
        {
            deadline?.clear();
            deadline = null;
            observer?.disconnect();
            for (let node = canvas; node; node = node.parentNode ?? node.host)
            {
                if (node.parentNode)
                {
                    observer?.observe(node.parentNode, { childList: true });
                }
            }
        }
        else if (!deadline)
        {
            if (canvas.ownerDocument)
            {
                observer?.observe(canvas.ownerDocument, { childList: true, subtree: true });
            }
            deadline = timerAt(deadlineOf(wait), ()=>{
                if (canvas.isConnected)
                {
                    changed();
                    return;
                }
                stop();
                gone();
            });
        }
    };
    /** @type {MutationObserver | null} */
    const observer = Observer && canvas.ownerDocument ? new Observer(changed) : null;
    changed();
    return stop;
}

/**
 * An engine in a worker, and where `draws` a graphics worker beside it.
 *
 * @param {string | URL | undefined} workerUrl @param {boolean} draws
 * @returns {Host}
 */
function openWorkers(workerUrl, draws){
    /** @typedef {{ worker: any, name: string, failed: boolean }} Engine */
    /** @returns {Engine} */
    const load = ()=>{
        const name = engineName();
        const worker = workerUrl === undefined
            ? new Worker(new URL('./engine.worker.js', import.meta.url), { type: 'module', name })
            : new Worker(workerUrl, { type: 'module', name });
        const engine = { worker, name, failed: false };
        worker.addEventListener?.('error', ()=>{
            engine.failed = true;
        });
        return engine;
    };
    /** The engine of the program that runs, and the next one's, which loads meanwhile: it is told
     * nothing until its program comes, so it has no file open and no run.
     * @type {Engine | null} */
    let engine = null;
    /** @type {Engine | null} */
    let next = load();
    // After the engine: what a start waits for is that one's.
    const graphics = draws ? openPageGraphics() : null;
    /** The size of the canvas the graphics worker has. */
    let canvas = /** @type {{ width: number, height: number } | null} */ (null);
    /** @type {ReturnType<typeof timerAt> | null} */
    let unused = null;
    const drop = ()=>{
        unused?.clear();
        unused = null;
        next?.worker.terminate();
        next = null;
    };
    /** @type {Host} */
    const host = {
        graphics,
        get worker(){
            return engine?.worker;
        },
        get failed(){
            return engine?.failed;
        },
        open(){
            if (engine)
            {
                return;
            }
            unused?.clear();
            unused = null;
            engine = next?.failed === false ? next : load();
            next = null;
            graphics?.handTo(engine.worker, canvas);
        },
        ahead(){
            next ??= graphics && !graphics.over() ? load() : null;
        },
        renew(size){
            const { worker, name } = /** @type {Engine} */ (engine);
            canvas = size;
            engine = null;
            worker.terminate();
            host.ready = engineOver(name);
            host.ahead?.();
            unused = timerAt(deadlineOf(AHEAD_MS), drop);
        },
        drop,
        close(){
            drop();
            engine?.worker.terminate();
            graphics?.end();
        },
    };
    return host;
}

/**
 * @param {'worker' | 'thread'} mode
 * @param {string | URL | undefined} workerUrl
 * @param {boolean} draws
 * @returns {Host}
 */
function openHost(mode, workerUrl, draws){
    if (mode === 'worker')
    {
        return openWorkers(workerUrl, draws);
    }
    // The local engine can receive the start arguments directly. Only an
    // explicit transfer needs the platform's ownership handoff, before the
    // run and its links exist. Close that port as soon as the start arrives.
    /** @type {ReturnType<typeof import('./serve.js').serveEngine> | null} */
    let serving = null;
    let closed = false;
    /** @type {MessageChannel | null} */
    let moving = null;
    const finish = ()=>{
        moving?.port1.close();
        moving?.port2.close();
        moving = null;
    };
    const local = {
        onmessage: /** @type {((event: any) => void) | null} */ (null),
        onerror: /** @type {((event: any) => void) | null} */ (null),
        /** @param {import('./messages.js').RequestMessage} data */
        startLocal(data){
            return serving?.start({ data });
        },
        moveStart(){
            const channel = new MessageChannel();
            moving = channel;
            channel.port2.onmessage = ({ data })=>{
                finish();
                local.startLocal(data);
            };
            channel.port2.onmessageerror = ()=>{
                finish();
                local.onerror?.(new Error('cannot transfer the start options'));
            };
            return channel.port1;
        },
        cancelMove: finish,
    };
    const ready = Promise.all([import('../app.js'), import('./serve.js')])
        .then(([engine, serve])=>{
            if (!closed)
            {
                serving = serve.serveEngine(null, { createApp: engine.createApp,
                    deliver: data=>local.onmessage?.({ data }) });
            }
        });
    return {
        worker: local,
        ready,
        close(){
            closed = true;
            finish();
            serving?.close();
            serving = null;
        },
    };
}

/**
 * Only an idle host has a watch. Keep the disposed controller out of the
 * observer's closure for as long as the page keeps the canvas.
 * @param {Host} host @param {object} viewport
 */
function keepIdle(host, viewport){
    host.unwatch = whenDetached(viewport, ()=>{
        hosts.delete(viewport);
        host.closed = true;
        host.close();
    });
}

/**
 * @param {CreateAppOptions} options
 * @returns {Promise<any>} the controller
 */
export async function createApp(options){
    // `on`: events the engine tells while it starts, subscribed before it does.
    const { host, canvas, container, transfer, workerUrl, on, ...start } = options;
    const mode = host ?? (typeof Worker === 'function' ? 'worker' : 'thread');
    if (mode === 'worker' && typeof start.win32?.http === 'function')
    {
        throw new Error(NOT_CARRIED);
    }
    const viewport = canvas ?? (container
        ? container.appendChild(container.ownerDocument.createElement('canvas'))
        : null);

    const kept = viewport ? hosts.get(viewport) ?? null : null;
    if (kept && !kept.unwatch)
    {
        throw new Error('this canvas is already running a program');
    }
    const { graphicsWorker = true } = /** @type {any} */ (start).device ?? {};
    const opened = kept ?? openHost(mode, workerUrl, typeof viewport?.transferControlToOffscreen
        === 'function' && (graphicsWorker === true || graphicsWorker === 'canvas'));
    if (viewport && !kept)
    {
        hosts.set(viewport, opened);
    }
    // A program starting on a kept host: its canvas is in use again.
    opened.unwatch?.();
    opened.unwatch = undefined;

    /** @type {any} */
    let app;
    try
    {
        await opened.ready;
        opened.open?.();
        app = await createRemoteApp({
            worker: opened.worker,
            // Transferred the first time; the host keeps it after that.
            canvas: kept ? null : viewport,
            options: start,
            transfer,
            on,
        });
    }
    catch (e){
        if (kept)
        {
            keepIdle(opened, viewport);
        }
        else
        {
            opened.close();
            if (viewport)
            {
                hosts.delete(viewport);
            }
        }
        throw e;
    }

    const disposeApp = app.dispose;
    /** A host with no canvas has nothing to keep it for once the program is gone.
     * @param {boolean} last  no program will be started in the canvas again */
    const dispose = async last=>{
        // A host closed with its canvas answers nothing more.
        if (opened.closed)
        {
            return;
        }
        let leftAll = false;
        // The next engine loads while this one ends its program.
        last || opened.ahead?.();
        try
        {
            leftAll = await disposeApp();
        }
        finally
        {
            if (viewport && (leftAll || opened.failed && await opened.graphics?.comesOut()))
            {
                opened.renew?.({ width: viewport.width, height: viewport.height });
            }
            else if (viewport && mode === 'worker' && !opened.failed)
            {
                opened.drop?.();
                console.warn('bottlify: the engine showed this program itself and has its canvas:'
                    + ' its thread stays for the next, and what it keeps of this one with it');
            }
            else if (viewport && opened.failed)
            {
                // The canvas went with it.
                hosts.delete(viewport);
                opened.closed = true;
            }
            if (!viewport || opened.closed)
            {
                opened.close();
            }
            else
            {
                keepIdle(opened, viewport);
            }
        }
    };
    /** Closes an idle host at once. One that another program plays in is that program's. */
    const endCanvas = ()=>{
        if (viewport && opened.unwatch && !opened.closed)
        {
            opened.unwatch();
            hosts.delete(viewport);
            opened.closed = true;
            opened.close();
        }
    };
    /** @type {Promise<void> | undefined} */
    let disposing;
    /** @param {{ canvas?: 'over' }} [how]  `over`: no program will be started in the canvas again */
    app.dispose = async how=>{
        try
        {
            await (disposing ??= dispose(how?.canvas === 'over'));
        }
        finally
        {
            how?.canvas === 'over' && endCanvas();
        }
    };
    app.canvas = viewport;
    app.host = mode;
    return app;
}
