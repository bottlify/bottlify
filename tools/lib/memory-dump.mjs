/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each of the browser's processes holds, by the allocator that holds it: one
 * memory-infra dump of a detailed level, taken through tracing (`Tracing.requestMemoryDump`)
 * on the browser's own connection. A process's private footprint is what Windows'
 * Task Manager counts for it; the allocators below it (V8's heaps and code, the array
 * buffers, malloc, the GPU's) say what makes it up.
 */

/**
 * @typedef {{ pid: number, name: string, footprint: number | null,
 *     allocators: { name: string, bytes: number }[] }} ProcessMemory
 */

/**
 * @param {import('./cdp.mjs').CdpEndpoint} cdp  the browser's connection
 * @returns {Promise<ProcessMemory[]>}
 */
export async function dumpMemory(cdp){
    /** @type {any[]} */
    const events = [];
    const offData = cdp.on('Tracing.dataCollected', params=>{
        events.push(.../** @type {any} */ (params).value);
    });
    /** @type {() => void} */
    let offComplete = ()=>{};
    const complete = new Promise(done=>{
        offComplete = cdp.on('Tracing.tracingComplete', ()=>done(undefined));
    });
    try
    {
        await cdp.send('Tracing.start', {
            traceConfig: { includedCategories: ['disabled-by-default-memory-infra'],
                excludedCategories: ['*'], memoryDumpConfig: { triggers: [] } },
            transferMode: 'ReportEvents' });
        const answer = await cdp.send('Tracing.requestMemoryDump',
            { deterministic: true, levelOfDetail: 'detailed' }, null, 120_000);
        await cdp.send('Tracing.end');
        await complete;
        if (!/** @type {any} */ (answer)?.success)
        {
            throw new Error('memory dump: the browser did not take one');
        }
    }
    finally
    {
        offData();
        offComplete();
    }
    /** @type {Map<number, string>} */
    const names = new Map();
    for (const event of events)
    {
        if (event.ph === 'M' && (event.name === 'process_name' || event.name === 'process_labels'))
        {
            const named = event.args?.name ?? event.args?.labels;
            if (named)
            {
                names.set(event.pid, [names.get(event.pid), named].filter(Boolean).join(' '));
            }
        }
    }
    /** @type {ProcessMemory[]} */
    const out = [];
    for (const event of events)
    {
        const dumps = event.ph === 'v' ? event.args?.dumps : undefined;
        if (!dumps)
        {
            continue;
        }
        const footprint = dumps.process_totals?.private_footprint_bytes;
        /** @type {{ name: string, bytes: number }[]} */
        const allocators = [];
        for (const [name, dump] of Object.entries(dumps.allocators ?? {}))
        {
            const attrs = /** @type {any} */ (dump)?.attrs ?? {};
            // V8's dumps say their bytes as an allocated size where they give no size.
            const size = attrs.size ?? attrs.allocated_objects_size;
            // Four levels deep at most: what holds the bytes, not every object of it.
            if (size?.units === 'bytes' && name.split('/').length <= 4)
            {
                allocators.push({ name, bytes: parseInt(size.value, 16) });
            }
        }
        out.push({ pid: event.pid, name: names.get(event.pid) ?? 'unnamed',
            footprint: footprint === undefined ? null : parseInt(footprint, 16), allocators });
    }
    return out;
}

/**
 * The report's lines: each process by its footprint, its allocators of 8 MB or more.
 *
 * @param {ProcessMemory[]} processes
 */
export function memoryLines(processes){
    const mb = (/** @type {number} */ bytes)=>`${(bytes / 1048576).toFixed(0)} MB`;
    const lines = [];
    for (const one of [...processes].sort((a, b)=>(b.footprint ?? 0) - (a.footprint ?? 0)))
    {
        lines.push(`${one.name} (pid ${one.pid}): private footprint`
            + ` ${one.footprint === null ? 'not measured' : mb(one.footprint)}`);
        for (const allocator of one.allocators.filter(a=>a.bytes >= 8 << 20)
            .sort((a, b)=>(a.name < b.name ? -1 : 1)))
        {
            lines.push(`  ${mb(allocator.bytes).padStart(8)}  ${allocator.name}`);
        }
    }
    return lines;
}
