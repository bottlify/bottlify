/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which native code holds a renderer's live malloc and PartitionAlloc memory, by function.
 * The page's renderer is sampled through CDP (`Memory.startSampling`: Chromium's
 * SamplingHeapProfiler, process-wide, so the page, its workers and V8's compilers are all
 * in it); only what is allocated after sampling starts is seen. Each frame is named:
 *   - a module whose breakpad .sym is in the symbols dir (<dir>/<name>/<uuid>/<name>.sym,
 *     the layout of Electron's -symbols.zip) is looked up there;
 *   - any other module is given to atos (macOS system dylibs, from the shared cache);
 *   - an address in no module is code V8 made (JS, wasm, builtins): `[jit or unmapped]`;
 *   - what neither names stays module+0xoffset.
 * A live sample is charged to its first frame that is not an allocator, a shim, the
 * sampler or a generic container.
 */

import { execFileSync } from 'node:child_process';
import { closeSync, createReadStream, existsSync, openSync, readdirSync, readSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

/**
 * @typedef {{ name: string, uuid: string, baseAddress: string, size: number }} NativeModule
 * @typedef {{ size: number, total: number, stack: string[] }} NativeSample
 * @typedef {{ profile: { samples: NativeSample[], modules: NativeModule[] } }} RawProfile
 * @typedef {{ totalBytes: number, modules: NativeModule[], samples: NativeSample[] }} NamedProfile
 */

/** The mean bytes between samples: Chrome's default. */
export const INTERVAL = 65536;

/**
 * Starts sampling the renderer of a page's session.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp @param {string} sessionId
 */
export function startNativeHeap(cdp, sessionId, interval = INTERVAL){
    return cdp.send('Memory.startSampling', { samplingInterval: interval }, sessionId);
}

/**
 * The live samples since the start, written to `path` as they came, and sampling stopped.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp @param {string} sessionId @param {string} path
 * @param {Iterable<string>} [workers]  the page's workers' sessions
 * @returns {Promise<RawProfile>}
 */
export async function fetchNativeHeap(cdp, sessionId, path, workers = []){
    // A collection first, in every isolate: what only garbage holds would read as live.
    // Twice, because what two of them share goes with the last one's.
    const isolates = [sessionId, ...workers];
    for (const one of [...isolates, ...isolates])
    {
        await cdp.send('HeapProfiler.collectGarbage', {}, one).catch(()=>{});
    }
    const raw = /** @type {RawProfile} */ (await cdp.send('Memory.getSamplingProfile', {}, sessionId));
    await cdp.send('Memory.stopSampling', {}, sessionId).catch(()=>{});
    writeFileSync(path, JSON.stringify(raw));
    return raw;
}

/**
 * A frame's address: Linux writes ` <unknown>` after one its own symbols do not name.
 *
 * @param {string} a
 */
const addressOf = a=>BigInt(a.split(' ')[0]);

/**
 * The symbols of a module, and the name they give it: under its own name and number, or,
 * on Linux, by the build number their second line has (`INFO CODE_ID`) - a module there is
 * numbered by that and an age digit, and the program's own is named by its command line.
 *
 * @param {NativeModule} module @param {string | null} dir
 * @returns {{ file: string | null, name: string }}
 */
function symbolsOf({ name, uuid }, dir){
    const own = dir ? join(dir, name, uuid, `${name}.sym`) : '';
    if (!dir || !existsSync(dir) || existsSync(own))
    {
        return { file: own && existsSync(own) ? own : null, name };
    }
    for (const lib of foldersIn(dir))
    {
        for (const number of foldersIn(join(dir, lib)))
        {
            const file = join(dir, lib, number, `${lib}.sym`);
            const build = existsSync(file)
                ? /^INFO CODE_ID (\w+)/m.exec(head(file))?.[1] : undefined;
            if (build !== undefined && uuid.slice(0, -1) === build)
            {
                return { file, name: lib };
            }
        }
    }
    return { file: null, name };
}

/** The folders in one, whatever files lie beside them. @param {string} dir */
const foldersIn = dir=>readdirSync(dir, { withFileTypes: true })
    .filter(entry=>entry.isDirectory()).map(entry=>entry.name);

/** A file's first bytes, as text. @param {string} file */
function head(file){
    const fd = openSync(file, 'r');
    try
    {
        const bytes = Buffer.alloc(512);
        return bytes.toString('latin1', 0, readSync(fd, bytes, 0, bytes.length, 0));
    }
    finally
    {
        closeSync(fd);
    }
}

/** A return address is looked up one byte back, inside its call. @param {string} a @param {number} i */
const frameKey = (a, i)=>`${a}/${i ? 1 : 0}`;

/**
 * Names every frame of a raw profile.
 *
 * @param {RawProfile} raw @param {string | null} symbolsDir
 * @returns {Promise<NamedProfile>}
 */
export async function nameNativeHeap(raw, symbolsDir){
    const { samples, modules } = raw.profile;
    const mods = modules.map(m=>({ ...m, base: BigInt(m.baseAddress),
        end: BigInt(m.baseAddress) + BigInt(m.size) }));
    /** @type {Map<string, string>} */
    const names = new Map();
    /** @type {Map<typeof mods[0], Map<string, number>>} */
    const wanted = new Map();
    for (const sample of samples)
    {
        sample.stack.forEach((a, i)=>{
            const addr = addressOf(a);
            const m = mods.find(one=>addr >= one.base && addr < one.end);
            if (!m)
            {
                names.set(frameKey(a, i), `${a} [jit or unmapped]`);
                return;
            }
            if (!wanted.has(m))
            {
                wanted.set(m, new Map());
            }
            wanted.get(m)?.set(frameKey(a, i), Number(addr - m.base) - (i ? 1 : 0));
        });
    }
    for (const [m, offsets] of wanted)
    {
        const { file, name } = symbolsOf(m, symbolsDir);
        const unique = [...new Set(offsets.values())];
        const found = file !== null ? await breakpad(file, unique)
            : atos(m.name, m.base, unique);
        for (const [key, off] of offsets)
        {
            names.set(key, `${found.get(off) ?? `0x${off.toString(16)}`} (${name})`);
        }
    }
    const named = samples.map(s=>({ size: s.size, total: s.total,
        stack: s.stack.map((a, i)=>names.get(frameKey(a, i)) ?? a) }));
    return { totalBytes: named.reduce((t, s)=>t + s.total, 0), modules, samples: named };
}

/**
 * Sorted offsets looked up in a breakpad .sym in one streaming pass: FUNC records by
 * their range, PUBLIC records (no size) as the nearest below for what no FUNC covers.
 *
 * @param {string} file @param {number[]} offsets @returns {Promise<Map<number, string>>}
 */
export async function breakpad(file, offsets){
    offsets.sort((a, b)=>a - b);
    /** @type {Map<number, string>} */
    const found = new Map();
    /** @type {[number, string][]} */
    const pub = [];
    const lower = (/** @type {number} */ x)=>{
        let lo = 0;
        let hi = offsets.length;
        while (lo < hi)
        {
            const mid = (lo + hi) >> 1;
            offsets[mid] < x ? lo = mid + 1 : hi = mid;
        }
        return lo;
    };
    const input = createReadStream(file);
    for await (const line of createInterface({ input, crlfDelay: Infinity }))
    {
        // FUNC [m] address size param_size name / PUBLIC [m] address param_size name
        const p = line.split(' ');
        const m = p[1] === 'm' ? 1 : 0;
        if (p[0] === 'FUNC')
        {
            const start = parseInt(p[1 + m], 16);
            const end = start + parseInt(p[2 + m], 16);
            for (let i = lower(start); i < offsets.length && offsets[i] < end; i++)
            {
                found.set(offsets[i], p.slice(4 + m).join(' '));
            }
        }
        else if (p[0] === 'PUBLIC')
        {
            pub.push([parseInt(p[1 + m], 16), p.slice(3 + m).join(' ')]);
        }
    }
    pub.sort((a, b)=>a[0] - b[0]);
    for (const off of offsets.filter(one=>!found.has(one)))
    {
        let lo = 0;
        let hi = pub.length;
        while (lo < hi)
        {
            const mid = (lo + hi) >> 1;
            pub[mid][0] <= off ? lo = mid + 1 : hi = mid;
        }
        if (lo > 0)
        {
            found.set(off, `${pub[lo - 1][1]} [public]`);
        }
    }
    return found;
}

/**
 * atos for a module with no .sym. Those a profile names are macOS system dylibs from the
 * shared cache, mapped at one address in every process since boot, so this process's own
 * map resolves them; a name from another image is dropped.
 *
 * @param {string} name @param {bigint} base @param {number[]} offsets
 * @returns {Map<number, string>}
 */
function atos(name, base, offsets){
    /** @type {Map<number, string>} */
    const found = new Map();
    if (process.platform !== 'darwin')
    {
        return found;
    }
    try
    {
        const text = execFileSync('atos', ['-p', String(process.pid),
            ...offsets.map(o=>`0x${(base + BigInt(o)).toString(16)}`)],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 });
        text.trim().split('\n').forEach((line, i)=>{
            const r = /^(.*) \(in (.*)\)( \+ \d+)?$/.exec(line.trim());
            if (r && r[2] === name)
            {
                found.set(offsets[i], r[1] + (r[3] ?? ''));
            }
        });
    }
    catch {
        // atos unavailable: the frames stay module+offset.
    }
    return found;
}

/**
 * Allocator entry points, shims, the sampler and generic containers, tested on the name
 * before its argument list: the frame charged is the first below all of them.
 */
const ALLOCATOR = new RegExp('(?:^|[\\s*&])(?:_?malloc|calloc|realloc|_?posix_memalign|valloc'
    + '|aligned_alloc|free|operator new|operator delete|_?malloc_zone|mz_|default_zone_'
    + '|nanov2_|szone_|Shim\\w+'
    + '|allocator_shim::|base::allocator::|partition_alloc::|base::PoissonAllocationSampler'
    + '|base::SamplingHeapProfiler|base::UncheckedMalloc|base::UncheckedCalloc|WTF::Partitions::'
    + '|WTF::PartitionAllocator'
    + '|WTF::(?:Vector|VectorBuffer|HashTable|HashMap|HashSet|HashCountedSet)'
    + '|std::__Cr::|absl::|v8::internal::(?:Malloced|AlignedAlloc|AllocWithRetry|Malloc|Calloc'
    + '|AllocAtLeastWithRetry|NewArray|AllocatePages)'
    + '|cppgc::internal::(?:PageBackend|PageMemoryRegion)'
    + '|base::internal::(?:UncheckedAlloc|PartitionAlloc))');

/** The frame a sample is charged to. @param {NativeSample} sample */
export const chargedFrame = sample=>sample.stack.find(f=>!ALLOCATOR.test(f.split('(')[0]))
    ?? sample.stack.at(-1) ?? 'no stack';

/** The module in a named frame's last parentheses. @param {string} frame */
const moduleOf = frame=>/\(([^()]*)\)$/.exec(frame)?.[1] ?? 'unknown';

/**
 * The report: live bytes by charged frame, by its module, and the largest whole stacks.
 *
 * @param {NamedProfile} named @param {{ frames?: number, stacks?: number }} [limits]
 * @returns {string[]}
 */
export function nativeHeapLines(named, { frames = 40, stacks = 10 } = {}){
    if (named.samples.length === 0)
    {
        return ['not measured: no live samples'
            + ' - only what is allocated after sampling starts is seen'];
    }
    const mb = (/** @type {number} */ n)=>`${(n / 1048576).toFixed(1).padStart(7)} MB`;
    const group = (/** @type {(s: NativeSample) => string} */ key)=>{
        /** @type {Map<string, { bytes: number, n: number }>} */
        const groups = new Map();
        for (const s of named.samples)
        {
            const one = groups.get(key(s)) ?? { bytes: 0, n: 0 };
            one.bytes += s.total;
            one.n++;
            groups.set(key(s), one);
        }
        return [...groups].sort((a, b)=>b[1].bytes - a[1].bytes);
    };
    const lines = [
        `${mb(named.totalBytes).trim()} live (sampled estimate) in ${named.samples.length} samples`,
        'by first frame that is not an allocator (MB, samples):'];
    for (const [k, e] of group(chargedFrame).slice(0, frames))
    {
        lines.push(`${mb(e.bytes)} ${String(e.n).padStart(6)}  ${k.slice(0, 200)}`);
    }
    lines.push('by module of that frame:');
    for (const [k, e] of group(s=>moduleOf(chargedFrame(s))))
    {
        lines.push(`${mb(e.bytes)} ${String(e.n).padStart(6)}  ${k}`);
    }
    group(s=>s.stack.join('\n')).slice(0, stacks).forEach(([k, e], i)=>{
        lines.push(`stack #${i + 1}: ${mb(e.bytes).trim()} in ${e.n} samples`);
        for (const f of k.split('\n'))
        {
            lines.push(`    ${f.slice(0, 200)}`);
        }
    });
    return lines;
}
