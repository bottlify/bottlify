/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Minimal CDP (Chrome DevTools Protocol) client over WebSocket.
 */

/**
 * @typedef {Object} CdpMessage
 * @property {number} [id]
 * @property {string} [method]
 * @property {string | null} [sessionId]
 * @property {any} [params]
 * @property {any} [result]
 * @property {any} [error]
 */

export class CdpEndpoint {
    /**
     * @param {string} wsUrl
     */
    constructor(wsUrl){
        this.wsUrl = wsUrl;
        /** @type {WebSocket | null} */
        this.ws = null;
        /** @type {Map<number, { resolve: Function, reject: Function }>} */
        this.pending = new Map();
        /** @type {Map<string, Set<Function>>} */
        this.listeners = new Map();
        this.nextId = 1;
    }

    /** @returns {Promise<void>} */
    async open(){
        const ws = this.ws = new WebSocket(this.wsUrl);
        ws.addEventListener('message', event=>{
            let message;
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
            this.dispatch(message);
        });
        await new Promise((resolve, reject)=>{
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error',
                ()=>reject(new Error('WebSocket error while connecting to CDP')),
                { once: true });
        });
        ws.addEventListener('close', ()=>{
            for (const { reject } of this.pending.values())
            {
                reject(new Error('CDP connection closed'));
            }
            this.pending.clear();
        });
    }

    /**
     * @param {CdpMessage} message
     */
    dispatch(message){
        if (message.id != null)
        {
            const pending = this.pending.get(message.id);
            if (!pending)
            {
                return;
            }
            this.pending.delete(message.id);
            if (message.error)
            {
                pending.reject(new Error(`${message.error.message}`));
            }
            else pending.resolve(message.result);
            return;
        }
        if (message.method)
        {
            const listeners = this.listeners.get(message.method);
            if (listeners)
            {
                for (const listener of listeners)
                {
                    listener(message.params ?? {}, message.sessionId);
                }
            }
        }
    }

    /**
     * Sends a CDP command.
     *
     * @param {string} method
     * @param {any} [params]
     * @param {string | null} [sessionId]
     * @param {number} [timeoutMs]  30 s unless the command is known to take longer
     *     (a heap snapshot of a worker holding gigabytes)
     * @returns {Promise<any>} result payload
     */
    send(method, params = {}, sessionId = null, timeoutMs = 30000){
        /** @type {CdpMessage} */
        const message = { id: this.nextId++, method, params };
        if (sessionId)
        {
            message.sessionId = sessionId;
        }
        return new Promise((resolve, reject)=>{
            const id = /** @type {number} */ (message.id);
            if (!this.ws)
            {
                throw new Error('CDP: not open');
            }
            const timer = setTimeout(()=>{
                this.pending.delete(id);
                reject(new Error(`CDP command timed out: ${method}`));
            }, timeoutMs);
            // An answered command's timer would keep the process up till its time.
            const settled = (/** @type {Function} */ settle)=>(/** @type {any} */ value)=>{
                clearTimeout(timer);
                settle(value);
            };
            this.pending.set(id, { resolve: settled(resolve), reject: settled(reject) });
            this.ws.send(JSON.stringify(message));
        });
    }

    /**
     * Subscribes to CDP events.
     *
     * @param {string} method
     * @param {(params: any, sessionId?: string) => void} listener  with the session it came of
     * @returns {() => void} unsubscribe
     */
    on(method, listener){
        const listeners = this.listeners.get(method) ?? new Set();
        this.listeners.set(method, listeners.add(listener));
        return ()=>void listeners.delete(listener);
    }

    /** @returns {void} */
    close(){
        this.ws?.close();
    }
}

/**
 * A page a harness drives, opened so that it cannot take the pointer.
 *
 * A launcher or a game page asks for pointer lock when its canvas is clicked,
 * and a scripted click is one. On Windows the browser then confines the
 * machine's own cursor, headless or not, and the person at the machine cannot
 * use it while the harness plays. The page is opened blank, told that a lock
 * request does nothing, and only then sent where it was going; without the
 * lock the engine still has relative motion through movementX/Y
 * (`layers/input/dom.js`).
 *
 * @param {CdpEndpoint} cdp
 * @param {string} url
 * @returns {Promise<{ targetId: string, sessionId: string }>}
 */
export async function openPage(cdp, url){
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: 'Element.prototype.requestPointerLock = function(){ return Promise.resolve(); };',
    }, sessionId);
    await cdp.send('Page.navigate', { url }, sessionId);
    return { targetId, sessionId };
}
