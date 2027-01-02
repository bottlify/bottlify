/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExe } from '../fixtures/make-pe.mjs';
import {
    WINETEST, baselineWidth, checkNode, checkPackage, classify, createTranscript, extractTest,
    gameArguments, holdEngine, markdown, notTranslated, onEngine, parseArgs, parseOutput,
    regressions, runInChild, summarise,
    notAlone, translatedOn, translatorOf, widthOf, windowsOf,
} from './wine-tests.mjs';

/** @param {Partial<import('./wine-tests.mjs').ChildResult>} [extra] */
const result = (extra = {})=>({
    output: '', exitCode: 0, error: null, killed: false, died: null, wallMs: 10,
    unimplemented: [], divergences: [], missing: [], unresolved: [], ...extra,
});

test('the closing count, the failed checks and the skips are read from the text', ()=>{
    const parsed = parseOutput([
        'alpha.c:12: Test failed: expected 1, got 0\r',
        'alpha.c:30: Test succeeded inside todo block: held anyway',
        'alpha.c:40: Tests skipped: no device',
        'alpha.c:41: some trace',
        '0a2c:alpha: 120 tests executed (3 marked as todo, 0 as flaky, 2 failures), 1 skipped.',
    ].join('\n'), 'alpha');
    assert.deepEqual(parsed.summary, { executed: 120, todo: 3, flaky: 0, failures: 2, skipped: 1 });
    assert.deepEqual(parsed.failed.map(check=>[check.file, check.line, check.kind]), [
        ['alpha.c', 12, 'Test failed'],
        ['alpha.c', 30, 'Test succeeded inside todo block'],
    ]);
    assert.equal(parsed.failed[0].message, 'expected 1, got 0');
    assert.equal(parsed.skips, 1);
});

test('a line written in pieces is read once it is whole, with the elapsed time field too', ()=>{
    const parsed = parseOutput(['beta.c:7:', '1.250', ' Test failed: ', 'no\n',
        '0001:beta:2.000 1 tests executed (0 marked as todo, 1 failure), 0 skipped.\n'].join(''));
    assert.equal(parsed.failed.length, 1);
    assert.equal(parsed.summary?.failures, 1);
});

test('a child process\'s closing count does not stand in for the test\'s own', ()=>{
    const parsed = parseOutput([
        '0010:gamma: 900 tests executed (0 marked as todo, 0 as flaky, 0 failures), 0 skipped.',
        '0011:child: 5 tests executed (0 marked as todo, 0 as flaky, 5 failures), 0 skipped.',
    ].join('\n'), 'gamma');
    assert.equal(parsed.summary?.executed, 900);
});

test('a child running the same test is told apart by its process, and never closes the test', ()=>{
    const tail = '(0 marked as todo, 0 as flaky, 0 failures), 0 skipped.';
    const child = `2000:msg: 19 tests executed ${tail}`;
    const own = `1000:msg: 900 tests executed ${tail}`;
    assert.equal(parseOutput([child, own].join('\n'), 'msg', 0x1000).summary?.executed, 900);
    assert.equal(parseOutput([own, child].join('\n'), 'msg', 0x1000).summary?.executed, 900);
    assert.equal(parseOutput(child, 'msg', 0x1000).summary, null,
        'a test whose own process never closed has no count, whatever its child printed');
});

test('the names a --list prints are the program\'s tests', ()=>{
    const parsed = parseOutput('Valid test names:\r\n    one\r\n    two\r\n');
    assert.deepEqual(parsed.names, ['one', 'two']);
});

test('a run is classed by how it ended before by what it printed', ()=>{
    const passed = parseOutput(
        '1000:t: 3 tests executed (0 marked as todo, 0 failures), 0 skipped.');
    assert.equal(classify(result(), passed), 'pass');
    assert.equal(classify(result({ killed: true }), passed), 'timeout');
    assert.equal(classify(result({ died: 'child exited SIGSEGV' }), passed), 'engine-crash');
    assert.equal(classify(result({ error: { reason: 'runaway', message: '' } }), passed),
        'timeout');
    assert.equal(classify(result({ error: { reason: 'deadlock', message: '' } }), passed),
        'deadlock');
    assert.equal(classify(result({ error: { reason: 'host-call', message: 'TypeError' } }),
        passed), 'engine-crash');
    assert.equal(classify(result({ error: { reason: 'guest-fault',
        message: 'unimplemented import user32.dll!Foo, called from 0x401000' } }), passed),
    'unimplemented');
    assert.equal(classify(result({ error: { reason: 'guest-fault', message: 'page fault' } }),
        passed), 'guest-fault');
    // Windows refuses the same program: its manifest's assembly is not there.
    assert.equal(classify(result({ error: { reason: 'side-by-side',
        message: 'the side-by-side configuration is incorrect' } }), passed), 'not-loaded');
    // A library it imports is nowhere: the system ends it before its first instruction.
    assert.equal(classify(result({ exitCode: 0xc0000135 }), parseOutput('')), 'not-loaded');
    assert.equal(classify(result({ exitCode: 0xc0000135 | 0 }), parseOutput('')), 'not-loaded');
    assert.equal(classify(result({ exitCode: 1 }), parseOutput('')), 'no-summary');

    const empty = parseOutput('');
    assert.equal(classify(result(), empty), 'no-summary');
    assert.equal(classify(result(), parseOutput('Fatal: test \'x\' does not exist.')),
        'no-such-test');
    assert.equal(classify(result(), parseOutput(
        '1000:t: unhandled exception c0000005 at 00401000')), 'guest-exception');
    assert.equal(classify(result(), parseOutput(
        '1000:t: 3 tests executed (0 marked as todo, 0 as flaky, 1 failure), 0 skipped.')), 'fail');
    // Every check skipped, or none compiled in: the program held nothing to Windows.
    const nothing = '1000:t: 0 tests executed (0 marked as todo, 0 failures), 1 skipped.';
    assert.equal(classify(result(), parseOutput(nothing)), 'empty');
});

test('a run that did not finish counts the failed checks it printed', ()=>{
    const report = summarise('lib', 't', result({
        output: 'a.c:1: Test failed: x\na.c:2: Test failed: y\n',
        error: { reason: 'runaway', message: 'program did not finish' },
    }));
    assert.equal(report.status, 'timeout');
    assert.equal(report.failures, 2);
    assert.equal(report.executed, null);
});

test('the markdown groups a failing line checked in a loop and compares with a baseline', ()=>{
    const now = summarise('lib', 't', result({ output: [
        'a.c:5: Test failed: n=1', 'a.c:5: Test failed: n=2', 'a.c:9: Test failed: other',
        '1000:t: 10 tests executed (0 marked as todo, 0 as flaky, 3 failures), 0 skipped.',
    ].join('\n') }));
    const before = { ...now, failures: 7, status: 'fail' };
    const text = markdown({ build: 'b', width: 'i386', started: 's', tests: [now] },
        { failures: 20, baseline: { tests: [before] } });
    assert.match(text, /`a\.c:5` \(x2\): n=1/);
    assert.match(text, /\| lib:t \| - \| fail \| 10 \| 3 \| 0 \| 0 \| 0\.0 \| fail, 7 -> 3 \|/);
});

test('the names a test asked for and did not get are listed, but for the Wine probe', ()=>{
    const report = summarise('lib', 't', result({
        missing: ['ntdll.dll!wine_server_call', 'msvcrt.dll!_get_environ'] }));
    const text = markdown({ build: 'b', width: 'i386', started: 's', tests: [report] },
        { failures: 20, baseline: null });
    assert.match(text, /## Asked for by name and not found\n\n- lib:t: msvcrt\.dll!_get_environ\n/);
});

test('the gate finds a test that ended worse and a check failing that held, numbers aside', ()=>{
    /** @param {string} name @param {string} output @param {any} [ended] */
    const run = (name, output, ended = {})=>summarise('lib', name, result({ output, ...ended }));
    const summary = (/** @type {number} */ n)=>
        `1000:t: 9 tests executed (0 marked as todo, 0 as flaky, ${n} failures), 0 skipped.`;
    const baseline = { tests: [
        run('same', `a.c:5: Test failed: got 0x1234, n=1\n${summary(1)}`),
        run('fixed', `a.c:7: Test failed: x\n${summary(1)}`),
        run('broke', summary(0)),
        run('emptied', summary(0)),
        run('unloaded', '1000:t: unhandled exception c0000005 at 00401000'),
        run('stillunloaded', '', { exitCode: 0xc0000135 }),
        run('newcheck', `a.c:1: Test failed: old\n${summary(1)}`),
    ] };
    const report = { tests: [
        // The same check at another line of another build, its numbers moved.
        run('same', `a.c:6: Test failed: got 0x9999, n=2\n${summary(1)}`),
        run('fixed', summary(0)),
        run('broke', '', { error: { reason: 'runaway', message: 'program did not finish' } }),
        // The library it checked went missing: every check skipped.
        run('emptied', '1000:t: 0 tests executed (0 marked as todo, 0 failures), 1 skipped.'),
        // Even from a run that stopped in the guest, one that no longer loads is worse.
        run('unloaded', '', { exitCode: 0xc0000135 }),
        run('stillunloaded', '', { exitCode: 0xc0000135 }),
        run('newcheck', `a.c:1: Test failed: old\na.c:3: Test failed: new one\n${summary(2)}`),
        run('unseen', `a.c:2: Test failed: y\n${summary(1)}`),
    ] };
    assert.deepEqual(regressions(report, baseline), [
        'lib:broke: pass -> timeout',
        'lib:emptied: pass -> empty',
        'lib:unloaded: guest-exception -> not-loaded',
        'lib:newcheck: 1 failed check(s) the baseline did not have, first a.c:3: new one',
    ]);
    assert.deepEqual(regressions(baseline, baseline), [], 'a run against itself');
});

test('each library runs on the Windows its tests are written for', ()=>{
    assert.equal(windowsOf('kernel32'), 'win7');
    assert.equal(windowsOf('comctl32'), 'win7');
    assert.equal(windowsOf('combase'), 'win10', 'only Windows 10 has it');
    assert.equal(windowsOf('shcore'), 'win10');
    assert.equal(windowsOf('windows.gaming.input'), 'win10', 'the Windows Runtime\'s');
    const importing = (/** @type {string} */ dll, /** @type {string} */ name)=>
        [{ dll: 'KERNEL32.dll', names: ['Sleep'] }, { dll, names: [name] }];
    assert.equal(windowsOf('msxml6', importing('combase.dll', 'CoInitializeEx')), 'win10',
        'its program imports what Windows 7 has not');
    assert.equal(windowsOf('kernel32',
        importing('advapi32.dll', 'EnumDynamicTimeZoneInformation')), 'win10', 'or a function');
    assert.equal(windowsOf('msxml3', importing('ole32.dll', 'CoInitializeEx')), 'win7');
});

/**
 * A winetest of one test program: a TESTRES resource by name, in one section.
 *
 * @param {32 | 64} bits @param {string} name @param {number[]} program
 */
function winetestOfOne(bits, name, program){
    const file = Buffer.alloc(0x600);
    const wide = bits === 64;
    file.write('MZ');
    file.writeUInt32LE(0x40, 0x3c);
    file.write('PE\0\0', 0x40, 'latin1');
    file.writeUInt16LE(wide ? 0x8664 : 0x14c, 0x44);
    file.writeUInt16LE(1, 0x46);
    const optionalSize = wide ? 0xf0 : 0xe0;
    file.writeUInt16LE(optionalSize, 0x54);
    const optional = 0x58;
    file.writeUInt16LE(wide ? 0x20b : 0x10b, optional);
    file.writeUInt32LE(0x1000, optional + 32);
    file.writeUInt32LE(0x200, optional + 36);
    file.writeUInt32LE(0x2000, optional + 56);
    file.writeUInt32LE(0x200, optional + 60);
    const directories = optional + (wide ? 112 : 96);
    file.writeUInt32LE(16, directories - 4);
    file.writeUInt32LE(0x1000, directories + 16);
    file.writeUInt32LE(0x400, directories + 20);
    const section = optional + optionalSize;
    file.write('.rsrc', section);
    file.writeUInt32LE(0x400, section + 8);
    file.writeUInt32LE(0x1000, section + 12);
    file.writeUInt32LE(0x400, section + 16);
    file.writeUInt32LE(0x200, section + 20);

    // Three directories of one entry each - type, name, language - then the data entry.
    const at = 0x200;
    const text = (/** @type {number} */ offset, /** @type {string} */ value)=>{
        file.writeUInt16LE(value.length, at + offset);
        file.write(value, at + offset + 2, 'utf16le');
    };
    file.writeUInt16LE(1, at + 12);
    file.writeUInt32LE((0x80000000 | 0x80) >>> 0, at + 16);
    file.writeUInt32LE((0x80000000 | 0x18) >>> 0, at + 20);
    file.writeUInt16LE(1, at + 0x18 + 12);
    file.writeUInt32LE((0x80000000 | 0xa0) >>> 0, at + 0x18 + 16);
    file.writeUInt32LE((0x80000000 | 0x30) >>> 0, at + 0x18 + 20);
    file.writeUInt16LE(1, at + 0x30 + 14);
    file.writeUInt32LE(0x409, at + 0x30 + 16);
    file.writeUInt32LE(0x48, at + 0x30 + 20);
    file.writeUInt32LE(0x1100, at + 0x48);
    file.writeUInt32LE(program.length, at + 0x4c);
    text(0x80, 'TESTRES');
    text(0xa0, name);
    Buffer.from(program).copy(file, at + 0x100);
    return new Uint8Array(file);
}

test('a test program is lifted out of the winetest of either width', async()=>{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        const winetest = winetestOfOne(bits, 'VERSION_TEST.EXE', [0x4d, 0x5a, bits]);
        assert.deepEqual([...await extractTest(winetest, 'version') ?? []], [0x4d, 0x5a, bits]);
        assert.equal(await extractTest(winetest, 'msvcrt'), null);
    }
});

test('--x64 takes the x86-64 winetest, and keeps its programs apart from the i386 ones', ()=>{
    const i386 = parseArgs(['version']);
    const x64 = parseArgs(['--x64', 'version']);
    assert.match(i386.winetest ?? '', /winetest\.exe$/);
    assert.match(x64.winetest ?? '', /winetest64\.exe$/);
    assert.equal(i386.winetestUrl, WINETEST.i386.url);
    assert.equal(x64.winetestUrl, WINETEST.x64.url);
    assert.notEqual(i386.build.extracted, x64.build.extracted,
        'one name in both widths is two programs');
    assert.deepEqual(x64.specs, ['version']);
    assert.equal(parseArgs(['--x64', '--winetest', 'mine.exe']).winetest, 'mine.exe');
});

test('a browser runs the engine and the graphics in workers of their own, as a page of the product'
    + ' does, unless it is told to keep to the page', ()=>{
    const launched = (/** @type {string[]} */ ...more)=>{
        const { browser, onPage, timeout, adapter } = parseArgs(['d3d9:visual', '--browser',
            ...more]);
        assert.ok(browser);
        return gameArguments('wine-d3d9', 'd3d9', 'visual', { timeout, adapter, onPage },
            'out.txt');
    };
    const workers = ['--worker', '--graphics-worker'];
    assert.deepEqual(launched().filter(word=>workers.includes(word)), workers);
    assert.deepEqual(launched('--on-page').filter(word=>workers.includes(word)), []);
    assert.throws(()=>parseArgs(['d3d9:visual', '--on-page']), /--browser/);
});

test('--raw names where each test\'s output is kept, and is no library', ()=>{
    const options = parseArgs(['--raw', 'kept', 'version']);
    assert.equal(options.raw, 'kept');
    assert.deepEqual(options.specs, ['version']);
    assert.equal(parseArgs(['version']).raw, undefined);
});

test('a winetest of the other width than asked for is refused, by what it is', async()=>{
    const i386 = await widthOf(winetestOfOne(32, 'VERSION_TEST.EXE', [1]));
    const x64 = await widthOf(winetestOfOne(64, 'VERSION_TEST.EXE', [1]));
    assert.deepEqual([i386, x64], ['i386', 'x86-64']);
    checkPackage('winetest.exe', i386, WINETEST.i386);
    checkPackage('winetest64.exe', x64, WINETEST.x64);
    assert.throws(()=>checkPackage('mine.exe', x64, WINETEST.i386),
        /mine\.exe holds x86-64 tests, not i386 ones: run with --x64/);
    assert.throws(()=>checkPackage('mine.exe', i386, WINETEST.x64),
        /mine\.exe holds i386 tests, not x86-64 ones: run without --x64/);
});

test('a baseline of the other width is refused, and one without a width is taken as i386', ()=>{
    assert.equal(baselineWidth({ width: 'x86-64' }, 'x86-64'), 'x86-64');
    assert.equal(baselineWidth({}, 'i386'), 'i386');
    assert.throws(()=>baselineWidth({ width: 'i386' }, 'x86-64'), /baseline is of i386/);
    assert.throws(()=>baselineWidth({}, 'x86-64'), /says no width and is taken as i386/);
});

test('the report says the width its tests ran at', ()=>{
    const text = markdown({ build: 'abc', width: 'x86-64', started: 'now', tests: [] },
        { failures: 5, baseline: null });
    assert.match(text, /Tests from Wine build abc, x86-64, started now\./);
});

test('a node older than package.json asks for is refused, with both versions', ()=>{
    checkNode('24.0.0', '>=24');
    checkNode('25.1.0', '>=24');
    assert.throws(()=>checkNode('22.24.0', '>=24'), /node 22\.24\.0.*>=24/);
    assert.throws(()=>checkNode('24.0.0', '^24 || 26'), /cannot be read/);
});

test('lines that come round and round are counted, not kept, and a program of them told', ()=>{
    /** @type {string[]} */
    const spun = [];
    const kept = createTranscript(line=>spun.push(line));
    let text = kept.write('begin\nsa');
    for (let n = 0; n < 200_000; n++)
    {
        text += kept.write('me\nsa');
    }
    text += kept.write('me\nend') + kept.end();
    assert.ok(text.length < 1000, `${text.length} characters of 200 000 lines`);
    assert.match(text, /^begin\nsame\n/);
    assert.match(text, /\n\[199\d+ more lines as these before, not kept\]\nend$/);
    assert.deepEqual(spun, ['same'], 'told once');

    const two = createTranscript(line=>spun.push(line));
    let pair = '';
    for (let n = 0; n < 20_000; n++)
    {
        pair += two.write('one\ntwo\n');
    }
    assert.ok(pair.length < 2000, 'a loop of two lines');
    assert.equal(spun.length, 2);

    const endless = createTranscript(line=>spun.push(line));
    let dots = '';
    for (let n = 0; n < 60_000; n++)
    {
        dots += endless.write('.'.repeat(4097));
    }
    assert.ok(dots.length < 500_000 && spun.at(-1)?.startsWith('..'),
        'and of a line that never ends');

    const plain = createTranscript(()=>assert.fail('it does not spin'));
    const checks = Array.from({ length: 30_000 }, (_, n)=>`a.c:${n}: Test failed: no\n`).join('');
    assert.equal(plain.write(checks) + plain.end(), checks, 'all of a long output that goes on');
    const few = 'a.c:1: Test failed: no\n'.repeat(90);
    const again = createTranscript(()=>{});
    assert.equal(again.write(few) + again.end(), few, 'and a check that failed in a loop');
});

test('a program that prints one line for ever is stopped, and named by the line', async t=>{
    const folder = mkdtempSync(join(tmpdir(), 'wine-spins-'));
    t.after(()=>rmSync(folder, { recursive: true, force: true }));
    const u32 = (/** @type {number} */ n)=>[n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24];
    const line = 'spin.c:7: still waiting\n';
    writeFileSync(join(folder, 'spin_test.exe'), buildExe({
        imports: { 'KERNEL32.dll': ['GetStdHandle', 'WriteFile'] },
        data: { line: [...Buffer.from(line)], wrote: [0, 0, 0, 0] },
        code: ({ iat, at })=>{
            const print = [0x6a, 0, 0x68, ...u32(at('wrote')), 0x6a, line.length,
                0x68, ...u32(at('line')), 0x53, 0xff, 0x15, ...u32(iat('WriteFile'))];
            return [0x6a, 0xf5, 0xff, 0x15, ...u32(iat('GetStdHandle')), 0x89, 0xc3,
                ...print, 0xe9, ...u32(-(print.length + 5))];
        },
    }));
    const ran = await runInChild(join(folder, 'spin_test.exe'), 'spin',
        { timeout: 60, corkConfig: {} });
    const report = summarise('spin', 'spin', ran);
    assert.equal(report.status, 'spinning');
    assert.equal(report.spins, 'spin.c:7: still waiting');
    assert.equal(report.died, null, 'it did not die');
    assert.ok(ran.output.length < 4000, `${ran.output.length} characters kept`);
});

test('--engine starts the child on that engine under Safari\'s name, and holds it to both', ()=>{
    assert.deepEqual(onEngine(undefined), {});
    const jsc = onEngine('jsc');
    assert.match(jsc.execArgv?.join(' ') ?? '', /^--preload .*safari-name\.preload\.mjs$/);
    assert.equal(jsc.env?.JSC_useWasmIPIntSIMD, '1');
    assert.match(onEngine('v8').execArgv?.join(' ') ?? '', /^--import file:.*safari-name/);
    assert.doesNotThrow(()=>holdEngine('v8', true));
    assert.throws(()=>holdEngine('jsc', true), /not measured, this is v8$/);
    assert.throws(()=>holdEngine('v8', false), /not named as Safari/);
    assert.equal(parseArgs(['--engine', 'jsc', 'msvcrt']).timeout, 400);
    assert.deepEqual(parseArgs(['--engine', 'jsc', 'msvcrt']).specs, ['msvcrt']);
    assert.equal(parseArgs(['msvcrt']).timeout, 120);
    assert.throws(()=>parseArgs(['--engine', 'gecko']), /jsc or v8/);
    assert.throws(()=>parseArgs(['--engine', 'jsc', '--browser']), /not with --browser/);
    assert.equal(translatedOn([{ translated: null }, { translated: 0 }]), false);
    assert.equal(translatedOn([{ translated: 0 }, { translated: 0.99 }]), true);
});

test('--translate-first is one of two arms, and a test not run translated is named', ()=>{
    assert.deepEqual(parseArgs(['--translate-first', 'tested', 'msvcrt']).corkConfig,
        { translateFirst: true });
    const played = parseArgs(['--translate-first', 'played', 'msvcrt']);
    assert.deepEqual([played.corkConfig, played.specs, played.translateFirst],
        [{ translateFirst: true, checkReads: null }, ['msvcrt'], true]);
    assert.equal(parseArgs(['msvcrt']).translateFirst, false);
    assert.throws(()=>parseArgs(['--translate-first', 'msvcrt']), /tested or played/);
    const one = { module: 'a', test: 'b', error: null, died: null, translated: 0.995,
        interpreted: { fault: 3 } };
    assert.deepEqual(notTranslated([one, { ...one, translated: null, interpreted: null },
        { ...one, translated: 0, died: 'child exited 1' }]), []);
    assert.deepEqual(notTranslated([{ ...one, translated: 0.2,
        interpreted: { fault: 3, size: 900 } }, { ...one, interpreted: null }]),
    ['a:b ran 20.0 % translated, interpreted 900 for size, 3 for fault',
        'a:b ran 99.5 % translated, and the engine does not know translateFirst']);
});

test('the translator is the engine\'s to choose, under Safari\'s name too', async()=>{
    assert.deepEqual(await translatorOf({ corkConfig: { emitRust: 'alone' } }), {});
    for (const [corkConfig, file] of /** @type {const} */ ([[{}, /translator-rust\.worker\.js$/],
        [{ emitRust: false }, /translator\.worker\.js$/]]))
    {
        const { workerUrl } = await translatorOf({ corkConfig, engine: 'v8' });
        assert.match(workerUrl ?? '', /safari-name\.worker\.mjs$/);
        assert.match(process.env.SAFARI_TRANSLATOR ?? '', file);
    }
    delete process.env.SAFARI_TRANSLATOR;
});

test('a run asked for the Rust emitter alone fails where the JavaScript emitted, or nobody says',
    ()=>{
        const alone = { emitRust: 'alone' };
        const of = (/** @type {number} */ left, /** @type {any[]} */ processes = [])=>({ processes,
            sum: { emitters: { taken: { regions: 9 }, left: { regions: left } } } });
        assert.equal(notAlone({}, undefined), null);
        assert.equal(notAlone(alone, of(0)), null);
        assert.match(notAlone(alone, of(2)) ?? '', /JavaScript emitted 2 regions, the Rust 9/);
        assert.match(notAlone(alone, { processes: [], sum: {} }) ?? '', /counts no emitters/);
        assert.match(notAlone(alone, of(0, [{ executors: [{ why: 'not measured: gone' }] }])) ?? '',
            /not measured \(not measured: gone\)/);
    });
