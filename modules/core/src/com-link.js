/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * COM between processes in workers of their own: the
 * run's class table (`ole32/remote.js`'s `createClassTable`, the service
 * control manager's) stays with the system, and a process across a link is
 * handed one of the same shape that asks it.
 *
 * The table already speaks in values. An endpoint is a number, a
 * registration names its class, its endpoint and its object by number, and
 * what one process sends another is a message of numbers, strings and bytes
 * the marshaler made (`oleaut32/marshal.js`). So a process's endpoint is
 * stood for on the system's side by one whose `deliver` asks the process
 * across its link, and a process asks the system for the endpoints of every
 * other: a call from one worker to a server in another goes through the
 * system's thread and back out, answered when the server answers. Each of
 * those is a call that does not block -- the caller's threads park as they do
 * for the network, and its link is looked at meanwhile -- so a call the server
 * makes back into its client while the client waits (a callback, COM's modal
 * loop) reaches the client the same way.
 *
 * A server a process asks to start is started by the run in a worker of its
 * own while the run has room, and otherwise beside the process that asked, in
 * its worker, as before.
 */

import { takeBytes } from './system/owned-bytes.js';

const RPC_E_DISCONNECTED = 0x80010108 | 0;
const RPC_E_SERVER_DIED = 0x80010007 | 0;

/** What a call to an endpoint that is gone answers. */
const GONE = Object.freeze({ hr: RPC_E_DISCONNECTED, disconnected: true });

/**
 * What a call answers whose server's process ended while it was delivered:
 * its link closed, and nothing will answer it. A proxy takes it as a server
 * gone (`disconnected`).
 */
const DIED = Object.freeze({ hr: RPC_E_SERVER_DIED, disconnected: true });

/** @param {Promise<any>} delivered */
const orDied = delivered=>delivered.catch(()=>DIED);

/**
 * The link's handlers that answer for the run's class table, for one process
 * across the link.
 *
 * @param {ReturnType<typeof import('./layers/win32/ole32/remote.js').createClassTable>} table
 * @param {Object} side
 * @param {(method: string, args: any[]) => Promise<any>} side.call
 *     a call to the process, which does not block
 * @param {((request: { command: string, clsid: string, service?: string }) =>
 *     { exited: Promise<unknown> } | null) | null} [side.launch]
 *     starts a server the process asked for in a worker of its own, or says
 *     there is no room
 */
export function comHandlers(table, side){
    /** The process's endpoints here, each with the key the table knows it by. @type {Map<number, object>} */
    const mine = new Map();
    /** Servers started for the process, by the number it waits on them by. @type {Map<number, Promise<unknown>>} */
    const launched = new Map();
    let nextLaunch = 1;

    /** @param {number} id */
    const end = async id=>{
        const key = mine.get(id);
        mine.delete(id);
        if (key)
        {
            await table.ended(key);
        }
    };

    return {
        handlers: {
            /** A process's endpoint, stood for here: what it exports is delivered to it. */
            attach(){
                // One process may hold several endpoints, each ended on its own.
                const key = {};
                /** @type {import('./layers/win32/ole32/remote.js').Endpoint} */
                const endpoint = {
                    process: key,
                    alive: true,
                    deliver: message=>orDied(side.call('deliver', [id, message])),
                    // What its proxies held it gave back itself, as it ended.
                    rundown: async()=>{},
                };
                const id = table.attach(endpoint);
                mine.set(id, key);
                return id;
            },
            /** @param {number} id */
            alive: id=>table.endpoint(id)?.alive === true,
            /** @param {number} id @param {any} message */
            deliver(id, message){
                const endpoint = table.endpoint(id);
                return endpoint?.alive ? endpoint.deliver(message) : GONE;
            },
            /** @param {any} entry */
            register: entry=>table.register(entry),
            /** @param {number} endpoint @param {number} cookie */
            revoke: (endpoint, cookie)=>table.revoke(endpoint, cookie),
            /** @param {number} endpoint */
            resume: endpoint=>table.resume(endpoint),
            /** @param {number} endpoint */
            suspend: endpoint=>table.suspend(endpoint),
            // The table keeps the decoded moniker after this handler returns.
            /** @param {any} entry */
            rotRegister(entry){
                if (entry?.moniker?.bytes instanceof Uint8Array)
                {
                    entry.moniker.bytes = takeBytes(entry.moniker.bytes);
                }
                return table.rotRegister(entry);
            },
            /** @param {number} cookie */
            rotRevoke: cookie=>table.rotRevoke(cookie),
            /** @param {string} key */
            rotFind: key=>table.rotFind(key),
            /** @param {number} cookie @param {number[]} time */
            rotNoteChange: (cookie, time)=>table.rotNoteChange(cookie, time),
            rotEntries: ()=>table.rotEntries(),
            /** @param {string} clsid */
            take: clsid=>table.take(clsid),
            // The RPC endpoints processes listen on, the run's.
            /** @param {string} key @param {number} endpoint */
            rpcListen: (key, endpoint)=>table.rpcListen(key, endpoint),
            /** @param {string} key */
            rpcServer: key=>table.rpcServer(key),
            /** @param {number} endpoint @param {string} [key] */
            rpcUnlisten: (endpoint, key)=>table.rpcUnlisten(endpoint, key),
            /**
             * Starts a server, and names it by a number to wait on: 0 when the
             * run has no room for one.
             *
             * @param {{ command: string, clsid: string, service?: string }} request
             */
            launch(request){
                const started = side.launch?.(request) ?? null;
                if (!started)
                {
                    return 0;
                }
                const number = nextLaunch++;
                launched.set(number, started.exited);
                started.exited.finally(()=>launched.delete(number)).catch(()=>{});
                return number;
            },
            /**
             * A service's process for the run, standing or started now in a worker of
             * its own: named by a number to wait on, and whether it was started now.
             * Null when the run has no room: the process starts it beside itself
             * (`holdService`).
             *
             * @param {{ command: string, service: string, clsid?: string }} request
             */
            serviceProcess(request){
                const one = table.serviceProcess(request, null, side.launch ?? (()=>null));
                if (!one)
                {
                    return null;
                }
                const number = nextLaunch++;
                launched.set(number, one.exited);
                one.exited.finally(()=>launched.delete(number)).catch(()=>{});
                return { number, fresh: one.fresh };
            },
            /** @param {string} name */
            serviceRunning: name=>table.serviceRunning(name),
            /** @param {string} name */
            holdService: name=>table.holdService(name),
            /** @param {string} name */
            releaseService: name=>table.releaseService(name),
            /** @param {number} number */
            exited: number=>launched.get(number) ?? null,
            /**
             * Number 0 names no server of the run's (one started beside the
             * process, which waits on its end itself); any other the run does
             * not know is one that ended already.
             *
             * @param {string} clsid @param {number} number
             */
            whenRegistered: (clsid, number)=>table.whenRegistered(clsid,
                number === 0 ? new Promise(()=>{}) : launched.get(number) ?? Promise.resolve()),
            /** @param {number[]} ids */
            ended: async ids=>{
                for (const id of ids)
                {
                    await end(id);
                }
            },
        },
        /** The process is gone: whatever of it is still in the table goes. */
        async gone(){
            for (const id of [...mine.keys()])
            {
                await end(id);
            }
        },
    };
}

/**
 * The run's class table as a process across a link sees it: the shape
 * `ole32/remote.js` takes as `host.table`.
 *
 * @param {{ ask: (method: string, args: any[]) => any,
 *     call: (method: string, args: any[]) => Promise<any>,
 *     tell: (method: string, args: any[]) => void,
 *     handlers: Record<string, any> }} link
 *     `ask` blocks for `comHandlers`' answer, `call` does not, `tell` sends what needs no
 *     answer; the process's
 *     own handlers are where what is delivered to it arrives
 * @param {import('./layers/win32/ole32/remote.js').ClassTableHooks} [hooks]
 *     how a server is started beside the process, for when the run has no
 *     room for one in a worker of its own
 */
export function remoteClassTable(link, hooks = {}){
    /** The endpoints of this process's own. @type {Map<number, import('./layers/win32/ole32/remote.js').Endpoint>} */
    const local = new Map();
    /** A server the run started, by the promise of its end. @type {WeakMap<Promise<unknown>, number>} */
    const started = new WeakMap();
    // Once per link: the worker's one app keeps one class table, which holds
    // every endpoint of every machine on the link.
    link.handlers.com = {
        /** @param {number} id @param {any} message */
        deliver: (id, message)=>local.get(id)?.deliver(message) ?? GONE,
    };
    return {
        hooks: {
            /**
             * @param {{ command: string, clsid: string, service?: string }} request
             * @param {unknown} process
             */
            launch(request, process){
                const number = link.ask('launch', [request]);
                if (number)
                {
                    // A link closed with it is this process ending: nobody waits.
                    const exited = link.call('exited', [number]).catch(()=>null);
                    started.set(exited, number);
                    return { exited };
                }
                return hooks.launch?.(request, process) ?? null;
            },
        },

        /**
         * A service's process for the run: started in a worker of the run's, or,
         * where the run has no room, beside this process and held in the run's
         * table while it stands.
         *
         * @param {{ command: string, service: string, clsid?: string }} request
         * @param {unknown} process
         * @returns {{ exited: Promise<unknown>, fresh: boolean } | null}
         */
        serviceProcess(request, process){
            const answer = link.ask('serviceProcess', [request]);
            if (answer)
            {
                const exited = link.call('exited', [answer.number]).catch(()=>null);
                started.set(exited, answer.number);
                return { exited, fresh: answer.fresh };
            }
            if (!link.ask('holdService', [request.service]))
            {
                // Another process started it meanwhile.
                return this.serviceProcess(request, process);
            }
            const launched = hooks.launch?.({ command: request.command, service: request.service,
                clsid: request.clsid ?? '' }, process) ?? null;
            if (!launched)
            {
                link.ask('releaseService', [request.service]);
                return null;
            }
            const release = ()=>link.tell('releaseService', [request.service]);
            launched.exited.then(release, release);
            return { exited: launched.exited, fresh: true };
        },

        /**
         * @param {{ command: string, service: string }} request @param {unknown} process
         * @returns {'started' | 'running' | null}
         */
        startService(request, process){
            const one = this.serviceProcess(request, process);
            return one === null ? null : one.fresh ? 'started' : 'running';
        },

        /** @param {string} name */
        serviceRunning: name=>link.ask('serviceRunning', [name]) === true,

        /** @param {import('./layers/win32/ole32/remote.js').Endpoint} endpoint */
        attach(endpoint){
            const id = link.ask('attach', []);
            local.set(id, endpoint);
            return id;
        },

        /** @param {number} id */
        endpoint(id){
            const own = local.get(id);
            if (own)
            {
                return own;
            }
            return {
                process: null,
                get alive(){
                    return link.ask('alive', [id]) === true;
                },
                deliver: (/** @type {any} */ message)=>orDied(link.call('deliver', [id, message])),
                rundown: async()=>{},
            };
        },

        /** @param {any} entry */
        register: entry=>link.ask('register', [entry]),
        /** @param {number} endpoint @param {number} cookie */
        revoke: (endpoint, cookie)=>link.ask('revoke', [endpoint, cookie]),
        /** @param {number} endpoint */
        resume: endpoint=>link.ask('resume', [endpoint]),
        /** @param {number} endpoint */
        suspend: endpoint=>link.ask('suspend', [endpoint]),
        /** @param {any} entry */
        rotRegister: entry=>link.ask('rotRegister', [entry]),
        /** @param {number} cookie */
        rotRevoke: cookie=>link.ask('rotRevoke', [cookie]),
        /** @param {string} key */
        rotFind: key=>link.ask('rotFind', [key]),
        /** @param {number} cookie @param {number[]} time */
        rotNoteChange: (cookie, time)=>link.ask('rotNoteChange', [cookie, time]),
        rotEntries: ()=>link.ask('rotEntries', []),
        /** @param {string} clsid */
        take: clsid=>link.ask('take', [clsid]),
        /** @param {string} key @param {number} endpoint */
        rpcListen: (key, endpoint)=>link.ask('rpcListen', [key, endpoint]),
        /** @param {string} key */
        rpcServer: key=>link.ask('rpcServer', [key]),
        /** @param {number} endpoint @param {string} [key] */
        rpcUnlisten: (endpoint, key)=>link.ask('rpcUnlisten', [endpoint, key]),

        /**
         * @param {string} clsid @param {Promise<unknown>} ended
         * @returns {Promise<boolean>}
         */
        whenRegistered(clsid, ended){
            const number = started.get(ended);
            if (number)
            {
                return link.call('whenRegistered', [clsid, number]);
            }
            // A server started beside this process: the run is told it is
            // waited on, and the wait ends with the server whichever comes first.
            return Promise.race([link.call('whenRegistered', [clsid, 0]),
                ended.then(()=>false, ()=>false)]);
        },

        /**
         * A process of this worker has ended: its endpoints are gone, and what
         * its proxies held goes back to the processes that lent it.
         *
         * @param {unknown} process
         */
        async ended(process){
            /** @type {number[]} */
            const gone = [];
            for (const [id, endpoint] of local)
            {
                if (endpoint.process !== process)
                {
                    continue;
                }
                endpoint.alive = false;
                await endpoint.rundown();
                local.delete(id);
                gone.push(id);
            }
            if (gone.length > 0)
            {
                await link.call('ended', [gone]);
            }
        },
    };
}
