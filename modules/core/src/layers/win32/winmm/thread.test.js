/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { RAN, RUN, jobLoopCode } from '../common/job-loop.js';
import { createNoticeThread } from './thread.js';

const PARKED = Object.freeze({ parked: true });
/** Where the loop's record is, on the thread's stack. */
const RECORD = 0xf00;

/** A machine with one thread and a memory the loop and the host share. */
function machine(/** @type {4 | 8} */ width){
    const memory = new Uint8Array(0x1000);
    let free = 0x100;
    /** @type {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any }>} */
    const traps = {};
    /** @type {any[]} */
    const created = [];
    /** @type {{ thread: any, result: number }[]} */
    const woken = [];
    /** @type {{ thread: any, reason: string }[]} */
    const blocked = [];
    /** @type {any} */
    let current = null;

    const guest = guestOver(memory, width);
    const notices = createNoticeThread({
        allocate: bytes=>{
            const at = free;
            free += bytes;
            return at;
        },
        guest,
        register: (name, fn)=>{
            traps[name] = fn;
            return 0x900;
        },
        createThread: options=>{
            const thread = { name: options.name, entry: options.entry, state: 'ready' };
            created.push(thread);
            return thread;
        },
        currentThread: ()=>current,
        block: (thread, reason)=>{
            thread.state = 'blocked';
            blocked.push({ thread, reason });
        },
        wake: (thread, result)=>{
            thread.state = 'ready';
            woken.push({ thread, result });
            return true;
        },
        park: ()=>PARKED,
    });

    /** What the loop reads out of its record. @param {number} [count] */
    const record = (count = 5)=>({
        entry: guest.ptr(RECORD),
        args: Array.from({ length: count }, (_, i)=>guest.ptr(RECORD + (1 + i) * width)),
    });
    /**
     * The loop asking for its next notice, as the trap sees it, with what the
     * last routine answered.
     *
     * @param {number} [answer]
     */
    const ask = (answer = 0)=>{
        current = created[0];
        return traps['<wave-notices>'].handler([RECORD, RAN, answer]);
    };

    /** The next notice, asked for. */
    const next = ()=>{
        assert.equal(ask(), RUN);
        return record();
    };

    return { memory, notices, created, woken, blocked, record, ask, next };
}

testAtWidths('the first notice makes the thread, whose entry is the loop', width=>{
    const m = machine(width);
    assert.equal(m.notices.diagnostics().started, false, 'nothing until something is owed');

    m.notices.deliver(0x38230b0, [0x1000, 0x3bd, 7, 0x300, 0]);

    assert.equal(m.created.length, 1);
    assert.equal(m.created[0].name, 'winmm');
    const entry = m.created[0].entry;
    const loop = jobLoopCode(0x900, 7, width);
    assert.deepEqual([...m.memory.slice(entry, entry + loop.length)], [...loop],
        'the loop was written where the thread starts');
    assert.equal(m.notices.diagnostics().queued, 1, 'the notice waits for the loop to ask');
});

testAtWidths('asking with a notice owed answers its record, and the loop is not stopped', width=>{
    const m = machine(width);
    m.notices.deliver(0x38230b0, [0x1000, 0x3bd, 7, 0x300, 0]);

    assert.equal(m.ask(), RUN);
    assert.deepEqual(m.record(), { entry: 0x38230b0, args: [0x1000, 0x3bd, 7, 0x300, 0] });
    assert.equal(m.blocked.length, 0);
    assert.equal(m.notices.diagnostics().delivered, 1);
});

testAtWidths('asking with nothing owed blocks and parks the thread, and the next notice wakes it',
    width=>{
        const m = machine(width);
        m.notices.deliver(0x38230b0, [1, 2, 3, 4, 5]);
        m.ask();

        const parked = m.ask();

        assert.equal(parked, PARKED);
        assert.equal(m.blocked.length, 1);
        assert.equal(m.blocked[0].thread, m.created[0]);
        assert.equal(m.notices.diagnostics().waiting, true);

        m.notices.deliver(0x38230b0, [6, 7, 8, 9, 10]);

        assert.equal(m.woken.length, 1);
        assert.equal(m.woken[0].thread, m.created[0]);
        assert.equal(m.woken[0].result, RUN);
        assert.deepEqual(m.record(), { entry: 0x38230b0, args: [6, 7, 8, 9, 10] },
            'woken with the record already filled in');
        assert.equal(m.notices.diagnostics().waiting, false);
    });

testAtWidths('notices queued while the routine runs go out one at a time, in order', width=>{
    const m = machine(width);
    m.notices.deliver(0xa0, [1, 0, 0, 0, 0]);
    m.ask();
    // The routine is running; two more buffers come back meanwhile.
    m.notices.deliver(0xa0, [2, 0, 0, 0, 0]);
    m.notices.deliver(0xa0, [3, 0, 0, 0, 0]);
    assert.equal(m.woken.length, 0, 'a running thread is not woken');
    assert.equal(m.notices.diagnostics().queued, 2);

    assert.deepEqual(m.next().args[0], 2);
    assert.deepEqual(m.next().args[0], 3);
    assert.equal(m.ask(), PARKED, 'and then it waits');
    assert.equal(m.notices.diagnostics().delivered, 3);
});

testAtWidths('a routine is given up to seven arguments, whole', width=>{
    const m = machine(width);
    // A quadword by value is one argument of an x86-64 routine: a REFERENCE_TIME.
    const args = width === 8 ? [2 ** 32 + 1, 2, 3n << 32n, 4, 5, 6, 7] : [1, 2, 3, 4, 5, 6, 7];
    m.notices.deliver(0xa0, [...args, 8]);
    m.ask();
    assert.deepEqual(m.record(8).args, [...args.map(Number), 0], 'and no eighth');
});

testAtWidths('a routine of fewer arguments gets zeros for the rest, and is told of its return',
    width=>{
        const m = machine(width);
        /** @type {string[]} */
        const returned = [];
        m.notices.deliver(0xa0, [0x50, 0x60], ()=>returned.push('first'));
        m.notices.deliver(0xb0, [7], ()=>returned.push('second'));
        assert.deepEqual(m.next().args, [0x50, 0x60, 0, 0, 0]);
        assert.deepEqual(returned, [], 'not until the loop asks again');
        assert.equal(m.notices.diagnostics().running, true);
        assert.deepEqual(m.next().args, [7, 0, 0, 0, 0]);
        assert.deepEqual(returned, ['first']);
        assert.equal(m.ask(), PARKED);
        assert.deepEqual(returned, ['first', 'second']);
        assert.equal(m.notices.diagnostics().running, false);
    });

testAtWidths('notices taken back by their tag never reach the loop', width=>{
    const m = machine(width);
    const going = {};
    m.notices.deliver(0xa0, [1]);
    m.notices.deliver(0xa0, [2], undefined, going);
    m.notices.deliver(0xa0, [3]);
    m.notices.deliver(0xa0, [4], undefined, going);
    assert.deepEqual(m.notices.drop(going).map(notice=>notice.args[0]), [2, 4]);
    assert.equal(m.next().args[0], 1);
    assert.equal(m.next().args[0], 3);
    assert.equal(m.ask(), PARKED);
});

testAtWidths('the routine\'s answer comes back with the next ask, to the one who queued it',
    width=>{
        const m = machine(width);
        /** @type {number[]} */
        const answers = [];
        m.notices.deliver(0x38230b0, [1], answer=>answers.push(answer));
        m.ask();
        m.ask(0x80004005);
        assert.deepEqual(answers, [0x80004005], 'an HRESULT the routine returned, unsigned');
    });
