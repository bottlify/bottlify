/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching, createLinkMemory, linkBytes, linkMemoryAt } from '@bottlify/cellar';
import { linkSide } from '../../../system/run-link.js';

/**
 * @typedef {import('@bottlify/cellar').MemoryHandle} Run
 * @typedef {import('@bottlify/cellar').Link} Link
 * @typedef {import('./record.js').Record} Row
 * @typedef {(detail: string) => void} Report
 * @typedef {{ library: string, entry: string }} Action
 */

/**
 * @typedef {import('./record.js').StreamSource['read']} Read
 * @typedef {(field: number, offset: number, into: Uint8Array) => Promise<number>} Fill
 * @typedef {(field: number, offset: number, length: number, use: Parameters<Read>[2])
 *     => Promise<void>} ReadField
 * @typedef {Record<string, (...args: any[]) => any>} Methods
 */

const SHAPE = { capacity: 16 << 10, stash: 4096 };

/**
 * Database streams stay in the database. An input record belongs to the action
 * until its call returns, so a callback can ask for one field by index.
 *
 * @param {Row} record
 */
export function fieldsOf(record){
    return record.fields.map(field=>field === null || typeof field !== 'object'
        ? field : { size: field.stream.size, name: field.stream.name });
}

/**
 * @param {any[]} fields
 * @param {(index: number, offset: number, length: number, use: Parameters<Read>[2],
 *     name: string) => Promise<void>} read
 * @returns {Row}
 */
export function recordFrom(fields, read){
    return { fields: fields.map((field, index)=>field === null || typeof field !== 'object'
        ? field : { position: 0, stream: { size: field.size,
            read: (offset, length, use)=>read(index, offset, length, use, field.name) } }) };
}

/**
 * @param {import('./record.js').StreamSource} stream
 * @param {number} offset @param {Uint8Array} into
 */
export async function fillStream(stream, offset, into){
    let count = 0;
    await stream.read(offset, Math.min(into.length, Math.max(0, stream.size - offset)), bytes=>{
        into.set(bytes, count);
        count += bytes.length;
    });
    return count;
}

/**
 * The reader owns a single page at most, even when the guest asks for the
 * entire stream. Both sides see the same destination. It goes back after
 * the synchronous consumer has written the last piece to its guest.
 *
 * @param {Run} run @param {(offset: number, into: Uint8Array) => Promise<number>} fill
 * @param {number} offset @param {number} length @param {Parameters<Read>[2]} use
 */
async function readRange(run, fill, offset, length, use){
    if (length === 0)
    {
        return;
    }
    const size = Math.min(length, 65536);
    const at = run.place(size, { name: 'msi' });
    try
    {
        for (let done = 0; done < length;)
        {
            const into = new Uint8Array(bufferReaching(run.memory, at + size), at,
                Math.min(size, length - done));
            const count = await fill(offset + done, into);
            if (!Number.isInteger(count) || count < 0 || count > into.length)
            {
                throw new RangeError('Invalid MSI stream read count');
            }
            if (!count)
            {
                break;
            }
            use(into.subarray(0, count));
            done += count;
        }
    }
    finally
    {
        run.give(at);
    }
}

/**
 * @template T
 * @param {Run} run @param {Parameters<Run['link']>[0]} end
 * @param {Record<string, Methods>} handlers @param {Report} lost
 * @param {(link: Link) => Promise<T>} work
 */
async function connected(run, end, handlers, lost, work){
    const side = linkSide({ handlers, lost });
    const link = side.open(run.link(end, side.handlers));
    const serving = link.serve().catch(error=>{
        link.close();
        lost(String(error));
    });
    try
    {
        return await work(link);
    }
    finally
    {
        link.close();
        await serving;
        await link.whenReleased();
    }
}

/**
 * The installation owns the link until the server exits, even if it never
 * joined or left without returning the DLL's answer.
 *
 * @param {Run} run @param {Action} start
 * @param {(read: ReadField) => Methods} methods
 * @param {(at: number) => { settle: () => Promise<number> } | null} launch
 * @param {Report} lost
 * @returns {Promise<number | null>}
 */
export async function serveCustomAction(run, start, methods, launch, lost){
    const at = run.place(linkBytes(SHAPE), { name: 'msi' });
    try
    {
        const { a } = createLinkMemory({ ...SHAPE, memory: run.memory, at });
        /** @type {Methods} */
        let calls;
        /** @type {number | null} */
        let result = null;
        return await connected(run, a, { session: {
            start: ()=>start,
            ask: async(name, args)=>{
                if (!Object.hasOwn(calls, name))
                {
                    lost(`a custom action server asked for ${name}, which is not carried`);
                    return null;
                }
                return await calls[name](...args) ?? null;
            },
            done: code=>{
                result = code >>> 0;
            },
        } }, lost, async link=>{
            calls = methods((i, offset, length, use)=>readRange(run, (pos, into)=>
                link.call('action', 'read', [i, pos, into]), offset, length, use));
            const server = launch(at);
            if (server)
            {
                await server.settle();
            }
            return result;
        });
    }
    finally
    {
        run.give(at);
    }
}

/**
 * Serialize session mutations from the DLL's threads, including releases made
 * just before it returns. A stream read during a callback must bypass this
 * queue because the call at its head is waiting on the callback.
 *
 * @param {Run} run @param {Link} link
 */
function sessionClient(run, link){
    /** @type {Row | null} */
    let current = null;
    let last = Promise.resolve();
    /** @param {string} call @param {any[]} args @param {Row | null} [row] */
    const askRecord = (call, args, row)=>{
        const asked = last.then(async()=>{
            current = row ?? null;
            try
            {
                if (row !== undefined)
                {
                    args.push(row ? fieldsOf(row) : null);
                }
                return await link.call('session', 'ask', [call, args]);
            }
            finally
            {
                current = null;
            }
        });
        last = asked.then(()=>{}, ()=>{});
        return asked;
    };
    return {
        /** @param {string} call @param {...any} args */
        ask: (call, ...args)=>askRecord(call, args),
        askRecord,
        /** @param {any[]} fields */
        record: fields=>recordFrom(fields, (_index, offset, length, use, name)=>
            readRange(run, (pos, into)=>link.call('session', 'ask',
                ['readStream', [name, pos, into]]), offset, length, use)),
        /** @type {Fill} */
        read: async(index, offset, into)=>{
            const field = current?.fields[index];
            if (!field || typeof field !== 'object')
            {
                throw new Error('No current MSI stream');
            }
            return fillStream(field.stream, offset, into);
        },
        /** @param {number} code */
        done: async code=>{
            await last;
            await link.call('session', 'done', [code]);
        },
    };
}

/** @typedef {ReturnType<typeof sessionClient>} SessionClient */

/**
 * @param {Run} run @param {number} at
 * @param {(start: Action, client: SessionClient) => Promise<number>} execute
 * @param {Report} lost
 */
export function runCustomAction(run, at, execute, lost){
    /** @type {SessionClient} */
    let client;
    return connected(run, linkMemoryAt(run.memory, at).b, { action: {
        read: (index, offset, into)=>client.read(index, offset, into),
    } }, lost, async link=>{
        client = sessionClient(run, link);
        const start = await link.call('session', 'start', []);
        await client.done(await execute(start, client));
        return 0;
    });
}
