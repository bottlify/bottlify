/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The whole of a tab in one table that adds up to its footprint (`game.mjs --tab S`): the
 * browser's own dump (`memory-dump.mjs`) says what each allocator of the page's process holds,
 * and what the page says of itself names it - the bottle by who has room in it, the heaps of the
 * engine's thread and the graphics worker by module, the translated wasm. What stays without a
 * name is the last line, never left out.
 */

const MB = 1 << 20;
/** A wasm page, the unit the run's memory is counted in. */
const PAGE = 65536;

/**
 * What the page says of its run at that moment (`harness.tabHeld`), in bytes.
 *
 * @typedef {{ length: number, touchedPages: number, freePages: number, programPages: number,
 *     cache: { placed: number, segments: number, index: number }, places: number,
 *     byName: Record<string, number>, wasm: { held: number, adopted: number } | null,
 *     gpu: { live: { count: number, bytes: number },
 *         holders: Record<string, { count: number, bytes: number }> } | null,
 *     d3d10: unknown }} TabHeld  `d3d10` what Direct3D 10 and 11 keep, by the renderer's names
 * @typedef {{ thread: string, modules: Map<string, { code: number, data: number }> }} ThreadHeap
 * @typedef {{ name: string, bytes: number, of?: Row[], named?: boolean }} Row
 */

/** The part of the source a module belongs to. @param {string} module */
export function sectionOf(module){
    if (/cellar\/(?:src\/)?/.test(module))
    {
        return 'cellar';
    }
    if (/(?:^|\/)cork\//.test(module))
    {
        return 'cork';
    }
    const path = module.replace(/^.*?(?:sandbox\/)?src\//, '');
    return /^layers\/(?:win32|graphics)\/[^/]+\/|^layers\/[^/]+|^[^/]+/.exec(path)?.[0]
        .replace(/\/$/, '') ?? module;
}

/** The largest rows, and the others as one. @param {Row[]} rows @param {number} most */
function largest(rows, most){
    const sorted = [...rows].sort((a, b)=>b.bytes - a.bytes);
    const rest = sorted.slice(most);
    return rest.length < 2 ? sorted : [...sorted.slice(0, most), { name: `${rest.length} more`,
        bytes: rest.reduce((sum, row)=>sum + row.bytes, 0) }];
}

/** @param {Row[]} rows */
const sum = rows=>rows.reduce((all, row)=>all + row.bytes, 0);

/** Rows and what they leave of a whole. @param {Row[]} rows @param {number} whole @param {string} rest */
const leaving = (rows, whole, rest)=>[...rows, { name: rest, bytes: whole - sum(rows) }];

/** @param {ThreadHeap} heap @param {number} most */
function sectionsOf({ modules }, most){
    /** @type {Map<string, number>} */
    const sections = new Map();
    for (const [module, { code, data }] of modules)
    {
        const section = module === '(none)' ? 'V8\'s own' : sectionOf(module);
        sections.set(section, (sections.get(section) ?? 0) + code + data);
    }
    return largest([...sections].map(([name, bytes])=>({ name, bytes })), most);
}

/**
 * A process's owners from its allocators alone, where its map was not read: the compiled wasm is
 * in what no allocator has then.
 *
 * @param {import('./memory-dump.mjs').ProcessMemory} one
 * @returns {import('./memory-dump.mjs').Accounting}
 */
export function accountedOf(one){
    if (one.accounted)
    {
        return one.accounted;
    }
    const size = (/** @type {string} */ name)=>
        one.allocators.find(allocator=>allocator.name === name)?.size ?? 0;
    const v8 = one.allocators.filter(({ name })=>/^v8\/[^/]+\/heap$|^v8\/shared$/.test(name))
        .reduce((all, { effective })=>all + effective, 0);
    /** @type {[string, number][]} */
    const owners = [['V8 heaps', v8], ['Oilpan (Blink GC)', size('blink_gc')],
        ['malloc, live', size('malloc/allocated_objects')],
        ['malloc, allocator overhead', size('malloc') - size('malloc/allocated_objects')],
        ['Blink partitions, live', size('partition_alloc/allocated_objects')],
        ['Blink partitions, allocator overhead',
            size('partition_alloc') - size('partition_alloc/allocated_objects')]];
    return { footprint: one.footprint ?? 0, isolates: [], collected: null,
        owners: owners.map(([owner, bytes])=>({ owner, bytes, how: 'from the dump' })) };
}

/**
 * @param {import('./memory-dump.mjs').Accounting} accounted  the page's process
 * @param {TabHeld} held @param {ThreadHeap[]} heaps @param {string} bottle  its row in the dump
 * @param {import('./memory-dump.mjs').Isolate[]} isolates  the page's
 * @param {number} [most]  rows of each part said by name
 * @returns {{ footprint: number, rows: Row[], unnamed: number }}
 */
export function tabAccount(accounted, held, heaps, bottle, isolates, most = 14){
    /** @param {RegExp} owner */
    const of = owner=>accounted.owners.filter(one=>owner.test(one.owner))
        .reduce((all, one)=>all + one.bytes, 0);
    // Its pages as the system has them, or as the run counts those it touched.
    const measured = accounted.owners.find(one=>one.owner === `wasm memory: ${bottle}`)?.bytes;
    const inBottle = measured ?? held.touchedPages * PAGE;
    /** @type {Row[]} */
    const rows = [];
    const names = Object.entries(held.byName).map(([name, bytes])=>({ name: `cache: ${name}`,
        bytes }));
    /** @type {Row[]} */
    const inside = [
        { name: 'the program\'s pages', bytes: held.programPages * PAGE },
        ...largest(names, most),
        { name: 'cache: placed, no name of a layer\'s', bytes: held.cache.placed - sum(names) },
        { name: 'cache: its segments\' room and index', bytes: held.cache.segments
            - held.cache.placed + held.cache.index },
        { name: 'pages free, touched before', bytes: held.freePages * PAGE },
    ];
    // Given out whole and touched as they are used: they are what the rest leaves, at the most.
    inside.push({ name: `places (links, rings, tables; ${(held.places / MB).toFixed(1)} given out)`,
        bytes: Math.max(0, Math.min(held.places, inBottle - sum(inside))) });
    rows.push({ name: `the bottle (${measured === undefined ? 'by its own count of pages'
        : 'measured'})`, bytes: inBottle, named: true,
    of: leaving(inside, inBottle, 'not named in the bottle') });
    const v8 = of(/^V8 heaps|^JS code/);
    const threads = heaps.map(heap=>{
        const parts = sectionsOf(heap, most);
        return { name: `heap of the ${heap.thread}`, bytes: sum(parts), of: parts };
    });
    // Each thread before and after it was collected: what went was garbage.
    const garbage = isolates.reduce((all, { before, after })=>
        all + (before && after ? Math.max(0, before.usedSize - after.usedSize) : 0), 0);
    const collected = isolates.reduce((all, { after })=>all + (after?.usedSize ?? 0), 0);
    if (isolates.length > 0)
    {
        threads.push({ name: 'heaps of the other threads', of: [],
            bytes: Math.max(0, collected - sum(threads)) },
        { name: 'garbage, gone once collected', bytes: garbage, of: [] });
    }
    rows.push({ name: 'V8 heaps, compiled JS in them', bytes: v8, named: true, of: leaving(threads,
        v8, isolates.length > 0 ? 'free room in the heaps'
            : 'other threads, garbage, free room in the heaps') });
    const wasm = of(/^wasm code/);
    if (wasm > 0)
    {
        rows.push({ name: 'translated wasm, compiled', bytes: wasm, named: true });
    }
    const buffers = isolates.reduce((all, one)=>all + (one.before?.backingStorageSize ?? 0), 0);
    const partitions = of(/^Blink partitions.*live$/);
    // The source's text is counted by V8 with the buffers beside its heap.
    rows.push({ name: 'buffers and source text beside the heaps',
        bytes: Math.min(buffers, partitions), named: true });
    rows.push({ name: 'Oilpan (the page\'s own objects)', bytes: of(/^Oilpan/), named: true });
    rows.push({ name: 'the browser\'s files, private pages', bytes: of(/^system: files/),
        named: true });
    rows.push({ name: 'allocators\' free room', bytes: of(/allocator overhead/), named: true });
    // V8 copies the bytes of every module it is handed, and keeps them in malloc for the
    // module's life. What it writes down of a module beside them is in what malloc leaves.
    const malloc = of(/^malloc, live$/);
    const copied = Math.min(malloc, held.wasm?.held ?? 0);
    rows.push({ name: 'V8\'s copy of the translated wasm\'s bytes, in malloc', bytes: copied,
        named: true });
    rows.push({ name: `malloc, live, by nobody's name${
        copied > 0 ? ' (V8\'s account of each module among it)' : ''}`, bytes: malloc - copied });
    rows.push({ name: 'Blink partitions, live, but the buffers',
        bytes: Math.max(0, partitions - buffers) });
    const rest = accounted.footprint - sum(rows);
    rows.push({ name: rest < 0 ? 'the allocators count more than the pages hold'
        : accounted.owners.some(one=>/^wasm code/.test(one.owner))
            ? 'in no allocator, by nobody\'s name'
            : 'in no allocator, by nobody\'s name, the compiled wasm among it', bytes: rest });
    return { footprint: accounted.footprint, rows,
        unnamed: sum(rows.filter(row=>!row.named && row.bytes > 0)) };
}

/**
 * @param {ReturnType<typeof tabAccount>} account @param {TabHeld} held
 * @param {number | null} gpuProcess  the GPU process's footprint
 * @returns {string[]}
 */
export function tabLines({ footprint, rows, unnamed }, held, gpuProcess){
    const mb = (/** @type {number} */ bytes)=>(bytes / MB).toFixed(1).padStart(8);
    const share = (/** @type {number} */ bytes)=>`${(100 * bytes / footprint).toFixed(0)}%`;
    const lines = [`${mb(footprint)} MB  the page's process`];
    for (const row of rows)
    {
        lines.push(`${mb(row.bytes)} MB  ${share(row.bytes).padStart(4)}  ${row.name}`);
        for (const part of row.of ?? [])
        {
            lines.push(`${mb(part.bytes)} MB           ${part.name}`);
            for (const one of part.of ?? [])
            {
                lines.push(`${mb(one.bytes)} MB               ${one.name}`);
            }
        }
    }
    lines.push(`${mb(unnamed)} MB  ${share(unnamed).padStart(4)}  UNNAMED IN ALL`);
    lines.push(held.wasm ? `  of the translated wasm's bytes, ${mb(held.wasm.adopted).trim()} MB of`
        + ` ${mb(held.wasm.held).trim()} came from the store`
        : '  translated wasm as bytes: not measured');
    lines.push(gpuProcess === null ? 'the GPU\'s process: not measured'
        : `${mb(gpuProcess)} MB  the GPU's process`);
    if (held.gpu)
    {
        lines.push(`${mb(held.gpu.live.bytes)} MB  made by us there, ${held.gpu.live.count}`
            + ' objects by their own size (the driver\'s memory may be the card\'s)');
        for (const [name, { count, bytes }] of Object.entries(held.gpu.holders))
        {
            lines.push(`${mb(bytes)} MB           ${name} (${count})`);
        }
    }
    else
    {
        lines.push('  what we made there: not measured');
    }
    if (held.d3d10)
    {
        lines.push(`Direct3D 10 and 11 say they hold: ${JSON.stringify(held.d3d10)}`);
    }
    return lines;
}
