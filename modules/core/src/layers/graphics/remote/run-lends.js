/* Trial only (item 34, step 2): what lends asked once a call would give each draw. */
const PAGE = 4096;
export const totals = { calls: 0, draws: 0, bytesByRun: 0, bytesByDraw: 0, wholes: 0, bytesFirst: 0, firstByDraw: 0, handedBytes: 0, moves: 0, askedStorages: 0,
    stale: 0, missing: 0, twoMoves: 0, samples: [] };
globalThis.__runLends ??= totals;
const T = globalThis.__runLends;

export function createRunLends(guest, watchWrites){
    /** buffer -> { body, known, watches: Map(base -> watch), events, start } */
    const tracked = new Map();
    let touched = new Set();
    const read = (address, length)=>{
        const out = new Uint8Array(length);
        guest.foldBytes(address, length, (_a, done, now)=>{ out.set(now, done); return _a; }, address);
        return out;
    };
    const entryOf = buffer=>{
        let e = tracked.get(buffer);
        if (!e)
        {
            e = { body: new Uint8Array(buffer.length), known: new Uint8Array(buffer.length), watches: new Map(),
                events: [], start: buffer.base, fresh: true, last: buffer.base };
            tracked.set(buffer, e);
        }
        return e;
    };
    /** The storage's bytes the clock says were written since it was last asked; all, the first time. */
    const lend = (e, buffer, base)=>{
        T.askedStorages++;
        const { length } = buffer;
        let watch = e.watches.get(base);
        const now = read(base, length);
        if (!watch)
        {
            watch = watchWrites(base, length);
            if (!watch) throw new Error('no watch');
            e.watches.set(base, watch);
            if (globalThis.__spareLate) { /* a spare's watch begun only now, its bytes not taken whole */ }
            else
            {
                T.wholes++;
                T.bytesFirst += length;
                e.body.set(now); e.known.fill(1);
                return;
            }
        }
        const pages = watch.changed ? listOf(watch, base, length) : watch.take(base, length).slice();
        for (const page of pages)
        {
            const from = Math.max(0, page * PAGE - base);
            const to = Math.min(length, (page + 1) * PAGE - base);
            if (to > from)
            {
                T.bytesByRun += to - from;
                e.body.set(now.subarray(from, to), from);
                e.known.fill(1, from, to);
            }
        }
    };
    const listOf = (watch, base, length)=>watch.take(base, length).slice();
    return {
        drew(buffer, from, to){
            const e = entryOf(buffer);
            touched.add(buffer);
            e.events.push({ draw: true, base: buffer.base, from: Math.max(0, from), to: Math.min(to, buffer.length) });
        },
        moved(buffer, left){
            const e = tracked.get(buffer);
            if (!e)
            {
                return;
            }
            T.moves++;
            touched.add(buffer);
            e.events.push({ draw: false, base: buffer.base, left });
        },
        byDraw(bytes, first){ T.bytesByDraw += bytes; T.firstByDraw += first; },
        /** The recorded call is over: what it would lend, then its draws against that. */
        ended(){
            T.calls++;
            for (const [buffer, e] of tracked)
            {
                if (!touched.has(buffer))
                {
                    // Written, and nothing drawn from it in this call: lent with it all the same.
                    lend(e, buffer, e.last);
                    continue;
                }
                lend(e, buffer, e.last);
                let moves = 0;
                for (const event of e.events)
                {
                    if (!event.draw)
                    {
                        moves++;
                        e.known.fill(0);
                        e.last = event.base;
                        lend(e, buffer, event.base);
                        continue;
                    }
                    T.draws++;
                    if (event.base !== e.last) throw new Error('a draw on a storage no move led to');
                    const now = read(event.base + event.from, Math.max(0, event.to - event.from));
                    let stale = 0; let missing = 0; let at = -1;
                    for (let k = 0; k < now.length; k++)
                    {
                        if (e.known[event.from + k] === 0) { missing++; at = at < 0 ? k : at; }
                        else if (e.body[event.from + k] !== now[k]) { stale++; at = at < 0 ? k : at; }
                    }
                    if (stale || missing)
                    {
                        T.stale += stale ? 1 : 0; T.missing += missing ? 1 : 0;
                        if (T.samples.length < 12) T.samples.push({ stale, missing, at, from: event.from, to: event.to, length: buffer.length, moves });
                    }
                }
                if (moves > 1) T.twoMoves++;
                e.events.length = 0;
            }
            touched = new Set();
        },
    };
}
if (!globalThis.__runLendsSaid)
{
    globalThis.__runLendsSaid = true;
    globalThis.process?.on('exit', ()=>console.log('RUNLENDS', JSON.stringify(T)));
}
