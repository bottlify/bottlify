/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The graphics worker as the page's own. A canvas is given to a worker once,
 * and what a worker opened ends with it, so an engine that opened this one could not end without
 * the canvas. The page opens it, and hands each engine a port to it. To an engine the port is the
 * worker (`workerOver`), and in the worker what comes by it is what came to the worker
 * (`servePorts`): neither side is told of the page between them.
 *
 * cold: once a program, and a canvas or a window's picture by its `postMessage`
 */

/** What the worker has to come out of the run of an engine that is no more. Chosen, generously. */
const ALONE_MS = 5000;
/** @type {Transferable[]} */
const NOTHING = [];

/**
 * @param {() => any} [make]  the worker
 */
export function openPageGraphics(make = ()=>new Worker(
    new URL('./graphics.worker.js', import.meta.url), { type: 'module' }))
{
    const worker = make();
    let over = false;
    /** To the engine it is handed to: how the worker failed. @type {MessagePort | null} */
    let engine = null;
    const end = ()=>{
        over = true;
        worker.terminate();
        engine?.close();
        engine = null;
    };
    worker.addEventListener('error', (/** @type {any} */ event)=>{
        engine?.postMessage({ failed: event?.message ?? 'the graphics worker failed' });
    });
    return {
        /** Whether it was ended, and the canvas it may have had with it. */
        over: ()=>over,
        end,
        /**
         * Handed to an engine, which the engine before had let go of.
         *
         * @param {any} to  the engine's worker
         * @param {{ width: number, height: number } | null} canvas  the size of the canvas it has
         */
        handTo(to, canvas){
            const commands = new MessageChannel();
            const said = new MessageChannel();
            engine?.close();
            engine = said.port1;
            // The engine's `terminate()` of it.
            engine.onmessage = end;
            worker.postMessage({ type: 'engine', port: commands.port1 }, [commands.port1]);
            to.postMessage({ type: 'graphics', port: commands.port2, said: said.port2, canvas },
                [commands.port2, said.port2]);
        },
        /**
         * Out of the run of an engine that failed and can ask it nothing: whether it came out with
         * the canvas. Ended where it did not.
         */
        async comesOut(){
            if (over)
            {
                return false;
            }
            const out = await new Promise(resolve=>{
                const timer = setTimeout(resolve, ALONE_MS, false);
                const answer = new MessageChannel();
                answer.port1.onmessage = ({ data })=>{
                    clearTimeout(timer);
                    answer.port1.close();
                    resolve(data.out);
                };
                worker.postMessage({ type: 'alone', answer: answer.port2 }, [answer.port2]);
            });
            out || end();
            return out;
        },
    };
}

/**
 * The page's graphics worker as an engine has it: what Cellar's `attach` and the layers ask of a
 * worker, over the ports `handTo` sent.
 *
 * @param {{ port: MessagePort, said: MessagePort }} handed
 */
export function workerOver({ port, said }){
    /** @type {Set<(event: any) => void>} */
    const hearErrors = new Set();
    said.onmessage = ({ data })=>{
        // cold: once a worker.
        for (const hear of [...hearErrors])
        {
            hear({ message: data.failed });
        }
    };
    port.start();
    return {
        /** @param {any} message @param {Transferable[]} [moved] */
        postMessage: (message, moved = NOTHING)=>port.postMessage(message, moved),
        /** @param {'message' | 'error'} type @param {(event: any) => void} hear */
        addEventListener: (type, hear)=>void (type === 'error' ? hearErrors.add(hear)
            : port.addEventListener(type, hear)),
        /** @param {'message' | 'error'} type @param {(event: any) => void} hear */
        removeEventListener: (type, hear)=>void (type === 'error' ? hearErrors.delete(hear)
            : port.removeEventListener(type, hear)),
        terminate: ()=>said.postMessage('end'),
    };
}

/** @param {() => Promise<boolean>} alone @param {MessagePort} answer */
async function comeOut(alone, answer){
    let out = false;
    try
    {
        out = await alone();
    }
    catch (e){
        console.error('the graphics worker did not come out of a run whose engine is gone:', e);
    }
    answer.postMessage({ out });
}

/**
 * The worker's end: its scope as what is served in it is given it, whose messages go to the engine
 * it was last handed to. `alone` takes it out of a run whose engine is gone.
 *
 * @param {any} scope @param {() => Promise<boolean>} alone
 */
export function servePorts(scope, alone){
    /** @type {MessagePort | null} */
    let engine = null;
    scope.addEventListener('message', (/** @type {any} */ event)=>{
        const { type, port, answer } = event.data ?? {};
        if (type === 'engine')
        {
            event.stopImmediatePropagation();
            engine?.close();
            engine = /** @type {MessagePort} */ (port);
            engine.onmessage = ({ data })=>{
                scope.dispatchEvent(new MessageEvent('message', { data }));
            };
        }
        else if (type === 'alone')
        {
            event.stopImmediatePropagation();
            void comeOut(alone, answer);
        }
    });
    return {
        /** @param {any} message @param {Transferable[]} [moved] */
        postMessage: (message, moved = NOTHING)=>(engine ?? scope).postMessage(message, moved),
        /** @param {string} type @param {(event: any) => void} hear */
        addEventListener: (type, hear)=>scope.addEventListener(type, hear),
        /** @param {string} type @param {(event: any) => void} hear */
        removeEventListener: (type, hear)=>scope.removeEventListener(type, hear),
    };
}
