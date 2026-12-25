/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { tellOpen } from './link-tell.js';

/**
 * Only a native MessagePort needs a transfer. The run names the recipient
 * and recalls a loan over the same ordered Cellar link. Its other end can
 * receive the port either side of those commands.
 *
 * @param {Pick<import('@bottlify/cellar').Link, 'tell'>} link
 * @param {{post: (message: any, transfer: MessagePort[]) => void}} worker
 * @param {number | null} [process]
 */
export function translatorSender(link, worker, process = null){
    return {
        /** @param {MessagePort} port @param {number} token */
        lend(port, token){
            if (!tellOpen(link, 'translator', 'lend', [token, process]))
            {
                returnTranslator(port);
                return;
            }
            try
            {
                worker.post({ type: 'translator-port', token, port }, [port]);
            }
            catch (e){
                tellOpen(link, 'translator', 'cancel', [token]);
                throw e;
            }
        },
        /** @param {number} token */
        recall(token){
            tellOpen(link, 'translator', 'recall', [token, process]);
        },
    };
}

/**
 * The token is unique across all workers in a pool. Keep an entry only
 * until its port and routing information have met and the receiver is ready.
 * Even a port still in transit must be returned when its loan was recalled.
 *
 * @typedef {{lend: (port: MessagePort, token: number, process: number | null) => void,
 *     recall: (token: number, process: number | null) => void}} TranslatorReceiver
 */
export function translatorInbox(){
    /** @type {TranslatorReceiver | null} */
    let target = null;
    /** @typedef {{port?: MessagePort, process?: number | null, cancelled?: boolean}} Waiting */
    /** @type {Map<number, Waiting>} */
    const waiting = new Map();
    /** @param {number} token @param {Waiting} entry */
    const settle = (token, entry)=>{
        if (entry.port && entry.cancelled)
        {
            waiting.delete(token);
            returnTranslator(entry.port);
        }
        else if (target && entry.port && entry.process !== undefined)
        {
            waiting.delete(token);
            target.lend(entry.port, token, entry.process);
        }
        else
        {
            waiting.set(token, entry);
        }
    };
    return {
        /** Whether a loan was told whose port has not come. */
        owed(){
            for (const entry of waiting.values())
            {
                if (entry.port === undefined)
                {
                    return true;
                }
            }
            return false;
        },
        /** @param {TranslatorReceiver} receiver */
        start(receiver){
            target = receiver;
            for (const [token, entry] of waiting)
            {
                settle(token, entry);
            }
        },
        /** @param {any} message */
        receive(message){
            if (message?.type === 'translator-port')
            {
                const { token, port } = message;
                const entry = waiting.get(token) ?? {};
                entry.port = port;
                settle(token, entry);
            }
        },
        handlers: {
            /** A transfer failed. No port will follow. @param {number} token */
            cancel(token){
                waiting.delete(token);
            },
            /** @param {number} token @param {number | null} process */
            lend(token, process){
                const entry = waiting.get(token) ?? {};
                entry.process = process;
                settle(token, entry);
            },
            /** @param {number} token @param {number | null} process */
            recall(token, process){
                const entry = waiting.get(token);
                if (entry)
                {
                    entry.cancelled = true;
                    settle(token, entry);
                }
                else
                {
                    target?.recall(token, process);
                }
            },
        },
    };
}

/** @param {MessagePort} port */
function returnTranslator(port){
    port.postMessage({ done: true });
    port.close();
}

/** @type {WeakMap<MessagePort, (data: any) => void>} */
const listeners = new WeakMap();

/** @this {MessagePort} @param {MessageEvent} event */
function deliver(event){
    listeners.get(this)?.(event.data);
}

/**
 * A compiled WebAssembly.Module and the ownership of a buffer can only
 * cross by structured clone. The pool handles worker loss separately.
 * @param {MessagePort} port
 */
export function portTranslator(port){
    return {
        /** @param {any} message @param {any[]} transfer */
        post: (message, transfer)=>port.postMessage(message, transfer),
        /** @param {(data: any) => void} handler */
        onMessage(handler){
            listeners.set(port, handler);
            port.onmessage = deliver;
            port.start?.();
        },
        onLost: ()=>{},
        terminate(){
            listeners.delete(port);
            port.onmessage = null;
            returnTranslator(port);
        },
    };
}
