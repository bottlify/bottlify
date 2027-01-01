/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The start-up that runs before `main`. What is checked here is what a wrong
 * answer costs: a program whose start-up cannot complete never reaches a line
 * anybody wrote, and from outside it is a process that maps, resolves every
 * import and exits.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStartupFunctions, splitCommandLine } from './startup.js';
import { guestWindow } from './guest-window.fixture.js';
import { windowsVersion } from '../kernel32/versions.js';
import { decodeAnsi } from '../kernel32/locale.js';
import { argBytesOf } from '../../../system/signature.js';

const HEAP_BASE = 0x00500000;

/** Guest memory as a flat array, plus a bump allocator over the top of it. */
/**
 * @param {string} [commandLine]
 * @param {{ version?: import('../kernel32/versions.js').WindowsVersion,
 *     expand?: (pattern: string) => string[] | null, [more: string]: any }} [options]  more: the
 *     host's own
 */
function fakeMachine(commandLine = '"C:\\App\\Game.exe"', { version, expand, ...more } = {}){
    const bytes = new Uint8Array(0x600000);
    let next = HEAP_BASE;
    /** @type {number[]} */
    const called = [];
    /** @type {number[]} */
    const exited = [];

    const machine = {
        bytes,
        called,
        exited,
        /** @param {number} address */
        u32: address=>(bytes[address] | bytes[address + 1] << 8
            | bytes[address + 2] << 16 | bytes[address + 3] << 24) >>> 0,
        /** @param {number} address @param {number[]} values */
        putU32s(address, values){
            values.forEach((value, index)=>{
                const at = address + index * 4;
                bytes[at] = value & 0xff;
                bytes[at + 1] = (value >>> 8) & 0xff;
                bytes[at + 2] = (value >>> 16) & 0xff;
                bytes[at + 3] = (value >>> 24) & 0xff;
            });
        },
        /** @param {number} address */
        string(address){
            let end = address;
            while (bytes[end] !== 0)
            {
                end++;
            }
            return decodeAnsi(bytes.subarray(address, end));
        },
        /** The vector at `address`, as the strings it points at. */
        /** @param {number} address */
        vector(address){
            const out = [];
            for (let at = address; machine.u32(at) !== 0; at += 4)
            {
                out.push(machine.string(machine.u32(at)));
            }
            return out;
        },
    };

    const fns = createStartupFunctions({
        guest: guestWindow(bytes),
        /** @param {number} size */
        allocate(size){
            const at = next;
            next += size + 15 & ~15;
            return at;
        },
        commandLine: ()=>commandLine,
        imagePath: ()=>'C:\\App\\Game.exe',
        /** @param {number} entry */
        callGuest: entry=>{
            called.push(entry);
            return Promise.resolve(0);
        },
        /** @param {number} code */
        exitProcess: code=>{
            exited.push(code);
            return 'parked';
        },
        /** @param {number} code */
        exit: code=>{
            exited.push(code);
        },
        version,
        ...expand ? { expand } : {},
        ...more,
    });
    return { machine, fns };
}

// --- the command line ---

test('a command line splits the way the C runtime splits it', ()=>{
    assert.deepEqual(splitCommandLine('game.exe -install'), ['game.exe', '-install']);
    assert.deepEqual(splitCommandLine('  game.exe\t-a  -b '), ['game.exe', '-a', '-b']);
    assert.deepEqual(splitCommandLine(''), [], 'no arguments at all is not one empty one');
});

test('a quoted path with a space in it stays one argument', ()=>{
    // The failure this prevents: a program splits its own installation
    // directory in two and then cannot find itself.
    assert.deepEqual(
        splitCommandLine('"C:\\Program Files\\Game\\game.exe" -q'),
        ['C:\\Program Files\\Game\\game.exe', '-q']);
});

test('backslashes before a quote follow the runtime\'s halving rule', ()=>{
    // An even run is halved and the quote still toggles; an odd run is halved
    // and the quote is a literal character. This is the runtime's rule and not
    // the shell's, and a path ending in a separator depends on it.
    assert.deepEqual(splitCommandLine('a\\\\"b c"'), ['a\\b c']);
    assert.deepEqual(splitCommandLine('a\\\\\\"b c'), ['a\\"b', 'c']);
    assert.deepEqual(splitCommandLine('"C:\\dir\\\\" next'), ['C:\\dir\\', 'next']);
});

test('an empty quoted argument is an argument', ()=>{
    assert.deepEqual(splitCommandLine('game.exe "" -x'), ['game.exe', '', '-x']);
});

// --- what the start-up asks for ---

test('__getmainargs hands back a vector the program can walk', ()=>{
    const { machine, fns } = fakeMachine('"C:\\App\\Setup.exe" /S "two words"');
    const ARGC = 0x1000;
    const ARGV = 0x1010;
    const ENV = 0x1020;

    assert.equal(fns.__getmainargs.handler([ARGC, ARGV, ENV, 0, 0]), 0);
    assert.equal(machine.u32(ARGC), 3);
    assert.deepEqual(machine.vector(machine.u32(ARGV)),
        ['C:\\App\\Setup.exe', '/S', 'two words']);

    // Not null: a program walks the environment to a terminator, and a null
    // pointer is what it checks to decide the runtime failed.
    assert.notEqual(machine.u32(ENV), 0);
    assert.deepEqual(machine.vector(machine.u32(ENV)), []);
});

test('__wgetmainargs hands back the same arguments in UTF-16', ()=>{
    const { machine, fns } = fakeMachine('"C:\\App\\Setup.exe" /S');
    assert.equal(fns.__wgetmainargs.handler([0x1000, 0x1010, 0x1020, 0, 0]), 0);
    assert.equal(machine.u32(0x1000), 2);
    const second = machine.u32(machine.u32(0x1010) + 4);
    assert.deepEqual([machine.bytes[second], machine.bytes[second + 1],
        machine.bytes[second + 2], machine.bytes[second + 3]], [0x2f, 0, 0x53, 0]);
    assert.notEqual(machine.u32(0x1020), 0, 'an environment, empty without one given');
});

test('__p___wargv points at __wgetmainargs\'s vector, made by whichever asks first', ()=>{
    const { machine, fns } = fakeMachine('"C:\\App\\Setup.exe" /S');
    assert.equal(argBytesOf(fns.__p___wargv), 0);
    const cell = fns.__p___wargv.handler([]);
    const vector = machine.u32(cell);
    assert.notEqual(vector, 0);
    const second = machine.u32(vector + 4);
    assert.deepEqual([...machine.bytes.subarray(second, second + 6)], [0x2f, 0, 0x53, 0, 0, 0]);
    fns.__wgetmainargs.handler([0x1000, 0x1010, 0x1020, 0, 0]);
    assert.equal(machine.u32(0x1010), vector, 'one vector');
});

test('asking twice gets the same vector, not a second one', ()=>{
    // Some start-up paths ask more than once, and two vectors leave a program
    // comparing pointers that are both its own and never equal.
    const { machine, fns } = fakeMachine();
    const ARGC = 0x1000;
    const ARGV = 0x1010;
    const ENV = 0x1020;

    fns.__getmainargs.handler([ARGC, ARGV, ENV, 0, 0]);
    const first = machine.u32(ARGV);
    fns.__getmainargs.handler([ARGC, ARGV, ENV, 0, 0]);

    assert.equal(machine.u32(ARGV), first);
});

test('__getmainargs expands an unquoted wildcard word when the program asks, each time', ()=>{
    // Wine's msvcrt test___getmainargs: "dir/*" is the files in dir, the
    // directory kept as typed; a word with a wildcard before its last
    // component, or a quoted one, stays as it is.
    const listing = ['a', 'test'];
    /** @type {string[]} */
    const asked = [];
    const { machine, fns } = fakeMachine(
        'test.exe data C:\\TEMP\\*\\* C:\\TEMP\\wine_test/* "C:\\q\\*" none\\*.x',
        { expand: pattern=>{
            asked.push(pattern);
            return pattern.startsWith('C:\\TEMP\\wine_test') ? listing.slice() : [];
        } });
    fns.__getmainargs.handler([0x1000, 0x1010, 0x1020, 0, 0]);
    assert.equal(machine.u32(0x1000), 6, 'no expansion unasked');
    assert.deepEqual(asked, []);
    fns.__getmainargs.handler([0x1000, 0x1010, 0x1020, 1, 0]);
    assert.deepEqual(machine.vector(machine.u32(0x1010)), ['test.exe', 'data',
        'C:\\TEMP\\*\\*', 'C:\\TEMP\\wine_test/a', 'C:\\TEMP\\wine_test/test', 'C:\\q\\*',
        'none\\*.x']);
    assert.equal(machine.u32(0x1000), 7);
    assert.equal(machine.u32(fns.__p___argc.handler([])), 7);
    assert.equal(machine.u32(fns.__p___argv.handler([])), machine.u32(0x1010));
    listing.push('b');
    fns.__getmainargs.handler([0x1000, 0x1010, 0x1020, 1, 0]);
    assert.equal(machine.u32(0x1000), 8, 'a file made since is found');
    assert.equal(machine.u32(fns.__p___argc.handler([])), 8);
    fns.__wgetmainargs.handler([0x1100, 0x1110, 0x1120, 1, 0]);
    assert.equal(machine.u32(0x1100), 8);
});

test('__getmainargs writes nothing through a null pointer', ()=>{
    const { fns } = fakeMachine();
    assert.equal(fns.__getmainargs.handler([0, 0, 0, 0, 0]), 0);
});

test('the arguments and _acmdln are in the ANSI page, as GetCommandLineA is', ()=>{
    // A program may read the command line through either and compare, so a
    // character outside ASCII is one byte of the page in both -- the euro sign
    // 0x80, e acute 0xe9 -- and not the several a UTF-8 spelling takes.
    const { machine, fns } = fakeMachine('C:\\\u20ac\\caf\u00e9.exe /\u2122');
    const ARGV = 0x1010;
    fns.__getmainargs.handler([0x1000, ARGV, 0x1020, 0, 0]);
    const argv = machine.u32(ARGV);
    assert.deepEqual([...machine.bytes.subarray(machine.u32(argv), machine.u32(argv) + 12)],
        [0x43, 0x3a, 0x5c, 0x80, 0x5c, 0x63, 0x61, 0x66, 0xe9, 0x2e, 0x65, 0x78]);
    assert.deepEqual([...machine.bytes.subarray(machine.u32(argv + 4), machine.u32(argv + 4) + 3)],
        [0x2f, 0x99, 0]);
    const line = new DataView(fns._acmdln.data().buffer).getUint32(0, true);
    assert.deepEqual([...machine.bytes.subarray(line + 3, line + 5)], [0x80, 0x5c]);
});

// --- the static constructors ---

test('_initterm calls every entry in the table, in order', ()=>{
    // These are the static constructors of every C++ object with global
    // lifetime. Skipping them is not a crash: it is a program whose globals are
    // all zero, behaving as though nothing was ever configured.
    const { machine, fns } = fakeMachine();
    const TABLE = 0x2000;
    machine.putU32s(TABLE, [0x401000, 0x402000, 0x403000]);

    const result = fns._initterm.handler([TABLE, TABLE + 12]);
    assert.equal(typeof result.then, 'function', 'running guest code waits');

    return result.then(()=>{
        assert.deepEqual(machine.called, [0x401000, 0x402000, 0x403000]);
    });
});

test('_initterm steps over the gaps the linker left', ()=>{
    // A padded section leaves null entries, and calling one is a jump to zero.
    const { machine, fns } = fakeMachine();
    const TABLE = 0x2000;
    machine.putU32s(TABLE, [0, 0x401000, 0, 0x402000, 0]);

    return fns._initterm.handler([TABLE, TABLE + 20]).then(()=>{
        assert.deepEqual(machine.called, [0x401000, 0x402000]);
    });
});

test('_initterm over an empty or backwards range calls nothing', ()=>{
    const { machine, fns } = fakeMachine();
    assert.equal(fns._initterm.handler([0x2000, 0x2000]), 0);
    assert.equal(fns._initterm.handler([0x2000, 0x1000]), 0);
    assert.equal(fns._initterm.handler([0, 0x2000]), 0);
    assert.deepEqual(machine.called, []);
});

test('_initterm_e stops at the first initialiser that fails', ()=>{
    // Each of these answers with a code, and running the rest after one has
    // failed runs initialisers that depend on it.
    const bytes = new Uint8Array(0x600000);
    /** @type {number[]} */
    const called = [];
    const fns = createStartupFunctions({
        guest: guestWindow(bytes),
        allocate: ()=>HEAP_BASE,
        commandLine: ()=>'game.exe',
        callGuest: entry=>{
            called.push(entry);
            return Promise.resolve(entry === 0x402000 ? 7 : 0);
        },
        exitProcess: ()=>'parked',
    });
    const TABLE = 0x2000;
    [0x401000, 0x402000, 0x403000].forEach((value, index)=>{
        const at = TABLE + index * 4;
        bytes[at] = value & 0xff;
        bytes[at + 1] = (value >>> 8) & 0xff;
        bytes[at + 2] = (value >>> 16) & 0xff;
        bytes[at + 3] = (value >>> 24) & 0xff;
    });

    return fns._initterm_e.handler([TABLE, TABLE + 12]).then((/** @type {number} */ code)=>{
        assert.equal(code, 7);
        assert.deepEqual(called, [0x401000, 0x402000], 'the third was not reached');
    });
});

// --- the runtime's own state ---

test('the runtime\'s globals are reachable and stay at one address', ()=>{
    // A program linked against the DLL cannot name these, so it reaches them
    // through an accessor -- and it writes through what it gets back, so the
    // same call has to answer with the same address every time.
    const { machine, fns } = fakeMachine();

    const commode = fns.__p__commode.handler([]);
    const fmode = fns.__p__fmode.handler([]);
    assert.notEqual(commode, 0);
    assert.notEqual(fmode, 0);
    assert.notEqual(commode, fmode, 'two globals, two addresses');
    assert.equal(fns.__p__commode.handler([]), commode);
    assert.equal(machine.u32(commode), 0);
    assert.deepEqual([...fns.__mb_cur_max.data()], [1, 0, 0, 0], 'the C locale: one byte');
});

test('exit ends the process and does not come back', ()=>{
    const { machine, fns } = fakeMachine();

    assert.equal(fns.exit.handler([3]), 'parked');
    assert.equal(fns._exit.handler([4]), 'parked');
    assert.equal(fns._amsg_exit.handler([5]), 'parked');
    assert.deepEqual(machine.exited, [3, 4, 5]);
});

test('exit runs what _onexit registered, last first, and then ends the process', async()=>{
    // atexit is built on _onexit and expects the function back, not zero: a
    // start-up that gets zero reads its own registration as a failure.
    const { machine, fns } = fakeMachine();
    assert.equal(fns._onexit.handler([0x401000]), 0x401000);
    assert.equal(fns._onexit.handler([0x402000]), 0x402000);

    assert.equal(await fns.exit.handler([7]), 0);
    assert.deepEqual(machine.called, [0x402000, 0x401000]);
    assert.deepEqual(machine.exited, [7]);

    assert.equal(fns.exit.handler([8]), 'parked', 'with nothing registered, exit parks at once');
    assert.equal(argBytesOf(fns._onexit), 4);
});

test('__dllonexit grows the table a library keeps in its own variables', ()=>{
    // The library walks the array between *pbegin and *pend itself when it is
    // detached, so the entries have to be there, in order, and both pointers
    // have to move. Minus one is how an untouched table is marked.
    const { machine, fns } = fakeMachine();
    const PBEGIN = 0x1000;
    const PEND = 0x1004;
    machine.putU32s(PBEGIN, [0xffffffff, 0xffffffff]);

    assert.equal(fns.__dllonexit.handler([0x401000, PBEGIN, PEND]), 0x401000);
    assert.equal(fns.__dllonexit.handler([0x402000, PBEGIN, PEND]), 0x402000);
    const begin = machine.u32(PBEGIN);
    assert.equal(machine.u32(PEND), begin + 8);
    assert.deepEqual([machine.u32(begin), machine.u32(begin + 4)], [0x401000, 0x402000]);
    assert.equal(argBytesOf(fns.__dllonexit), 12);
});

test('_acmdln is a variable holding the command line, and _adjust_fdiv is zero', ()=>{
    // A start-up reads the pointer through the address it imported; an export
    // that is code there is read as a pointer into the middle of a jump.
    const { machine, fns } = fakeMachine('"C:\\App\\Setup.exe" /S');
    const bytes = fns._acmdln.data();
    assert.equal(bytes.length, 4);
    const pointer = new DataView(bytes.buffer).getUint32(0, true);
    assert.equal(machine.string(pointer), '"C:\\App\\Setup.exe" /S');
    assert.deepEqual([...fns._adjust_fdiv.data()], [0, 0, 0, 0]);
});

test('_cexit runs the teardown and returns, which is not the same as exiting', ()=>{
    // A program calls this when it means to keep going afterwards, and ending
    // here would take away the rest of its shutdown.
    const { machine, fns } = fakeMachine();

    assert.equal(fns._cexit.handler([]), 0);
    assert.equal(fns._c_exit.handler([]), 0);
    assert.deepEqual(machine.exited, []);
});

test('_cexit runs what atexit and _onexit registered, last first, and returns', async()=>{
    // One register behind both calls, run once: exit after _cexit finds
    // nothing left to run.
    const { machine, fns } = fakeMachine();
    assert.equal(fns.atexit.handler([0x401000]), 0, 'atexit answers zero on success');
    assert.equal(fns._onexit.handler([0x402000]), 0x402000);
    assert.equal(fns.atexit.handler([0x403000]), 0);

    assert.equal(await fns._cexit.handler([]), 0);
    assert.deepEqual(machine.called, [0x403000, 0x402000, 0x401000]);
    assert.deepEqual(machine.exited, [], 'the process goes on');

    assert.equal(fns.exit.handler([2]), 'parked', 'nothing is left for exit to run');
    assert.deepEqual(machine.called, [0x403000, 0x402000, 0x401000]);
    assert.equal(argBytesOf(fns.atexit), 4);
});

test('exit ends the process as the thread that called it, whoever runs past the handlers',
    async()=>{
        /** @type {any[]} */
        const ended = [];
        const main = { id: 1 };
        /** @type {any} */
        let running = main;
        const { fns } = fakeMachine(undefined, { currentThread: ()=>running,
            callGuest: async()=>{
                running = null;
                return 0;
            },
            exit: (/** @type {any[]} */ ...said)=>void ended.push(said) });
        fns.atexit.handler([0x401000]);
        await fns.exit.handler([7]);
        assert.deepEqual(ended, [[7, main]]);
    });

test('_c_exit returns without running what atexit registered', ()=>{
    const { machine, fns } = fakeMachine();
    fns.atexit.handler([0x401000]);

    assert.equal(fns._c_exit.handler([]), 0);
    assert.deepEqual(machine.called, []);
    assert.deepEqual(machine.exited, []);
});

test('every entry point is cdecl and declares the stack it does not pop', ()=>{
    // The C runtime is cdecl: the caller cleans up. A handler marked stdcall
    // would have the stub pop the arguments as well, and the caller's stack
    // would be adrift by exactly the argument list on every call.
    const { fns } = fakeMachine();
    for (const [name, entry] of Object.entries(fns))
    {
        if (entry.data)
        {
            continue;
        }
        assert.equal(entry.convention, 'cdecl', `${name} is cdecl`);
    }
    assert.equal(argBytesOf(fns.__getmainargs), 20);
    assert.equal(argBytesOf(fns._initterm), 8);
    assert.equal(argBytesOf(fns.__p__commode), 0);
    assert.equal(argBytesOf(fns.exit), 4);
});

test('the version variables are the Windows the process is told it runs on', ()=>{
    // The runtime fills them from GetVersion at start-up, so they answer
    // what GetVersion does for the Windows the process was given.
    const { fns } = fakeMachine('"C:\\App\\Game.exe"', { version: windowsVersion('win7') });
    /** @param {string} name */
    const dword = name=>new DataView(fns[name].data().buffer).getUint32(0, true);
    assert.deepEqual(['_winmajor', '_winminor', '_winver', '_osver', '_osplatform'].map(dword),
        [6, 1, 0x0601, 7601, 2], 'VER_PLATFORM_WIN32_NT');
});

test('the version variables are GetVersion\'s figures, _HUGE is infinity, _environ a vector', ()=>{
    const { machine, fns } = fakeMachine('"C:\\App\\Game.exe"');
    /** @param {string} name */
    const dword = name=>new DataView(fns[name].data().buffer).getUint32(0, true);

    assert.equal(dword('_winmajor'), 5);
    assert.equal(dword('_winminor'), 1);
    assert.equal(dword('_winver'), 0x0501);
    assert.equal(dword('_osver'), 2600);
    assert.equal(new DataView(fns._HUGE.data().buffer).getFloat64(0, true), Infinity);
    const environ = dword('_environ');
    assert.notEqual(environ, 0, 'a vector, not null: a program walks it to its terminator');
    assert.equal(machine.u32(environ), 0, 'empty, as __getmainargs hands it');
});

test('_pgmptr and _wpgmptr hold the program\'s path, and their getters hand out the same', ()=>{
    const { machine, fns } = fakeMachine();
    const table = /** @type {Record<string, any>} */ (fns);
    const narrow = new DataView(table._pgmptr.data().buffer).getUint32(0, true);
    assert.equal(machine.string(narrow), 'C:\\App\\Game.exe');
    const out = HEAP_BASE - 16;
    assert.equal(table._get_pgmptr.handler([out]), 0);
    assert.equal(machine.u32(out), narrow, 'the variable\'s own string');

    const wide = new DataView(table._wpgmptr.data().buffer).getUint32(0, true);
    assert.equal(table._get_wpgmptr.handler([out]), 0);
    assert.equal(machine.u32(out), wide);
    assert.equal(machine.u32(wide) & 0xffff, 'C'.charCodeAt(0));

    const EINVAL = 22;
    assert.equal(table._get_pgmptr.handler([0]), EINVAL, 'nowhere to write is EINVAL');
});

test('at 64 bits past 4 GiB: argv, _pgmptr, _acmdln and the exit tables are whole pointers',
    ()=>{
        const base = 0x140000000;
        const bytes = new Uint8Array(0x4000);
        const view = new DataView(bytes.buffer);
        let next = base + 0x1000;
        const fns = /** @type {Record<string, any>} */ (createStartupFunctions({
            guest: guestWindow(bytes, { base, pointerSize: 8 }),
            allocate: size=>{
                const at = next;
                next += size + 15 & ~15;
                return at;
            },
            commandLine: ()=>'game.exe -x',
            imagePath: ()=>'C:\\App\\Game.exe',
            callGuest: ()=>Promise.resolve(0),
            exitProcess: ()=>'parked',
        }));
        /** @param {number} at */
        const quad = at=>view.getUint32(at - base, true)
            + view.getUint32(at - base + 4, true) * 2 ** 32;
        /** @param {Uint8Array} data */
        const pointerIn = data=>new DataView(data.buffer).getUint32(0, true)
            + new DataView(data.buffer).getUint32(4, true) * 2 ** 32;
        /** @param {number} at */
        const text = at=>String.fromCharCode(...bytes.subarray(at - base,
            bytes.indexOf(0, at - base)));

        const argv = quad(fns.__p___argv.handler([]));
        assert.ok(argv > base, 'the cell holds the vector whole');
        assert.deepEqual([text(quad(argv)), text(quad(argv + 8))], ['game.exe', '-x']);
        assert.equal(text(pointerIn(fns._pgmptr.data())), 'C:\\App\\Game.exe');
        assert.equal(text(pointerIn(fns._acmdln.data())), 'game.exe -x');
        const out = base + 0x100;
        bytes.fill(0xcc, 0x100, 0x108);
        assert.equal(fns._get_pgmptr.handler([out]), 0);
        assert.equal(text(quad(out)), 'C:\\App\\Game.exe', '_get_pgmptr\'s char *');

        const pbegin = base + 0x200;
        const pend = base + 0x208;
        const fn = 0x140001234;
        assert.equal(fns.__dllonexit.handler([fn, pbegin, pend]), fn);
        assert.equal(quad(pend) - quad(pbegin), 8, 'one entry');
        assert.equal(quad(quad(pbegin)), fn, 'the function, whole');
    });
