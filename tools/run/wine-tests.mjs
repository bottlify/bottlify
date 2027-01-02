/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Runs Wine's conformance tests as guest programs and counts where the engine
 * answers differently from Windows.
 *
 * Wine's tests are Win32 programs: `winetest.exe` carries one `<dll>_test.exe`
 * per library as a TESTRES resource, and each of those runs one named test per
 * invocation, printing `file.c:line: Test failed: ...` for every check that did
 * not hold and a closing `N tests executed (...)` line. A check that holds on
 * Windows and fails here is a divergence in our recreation of that contract,
 * which is exactly what this measures -- node only, no browser.
 *
 * The binaries are LGPL and stay local: `winetest.exe` lives in
 * `to_install/wine-tests/` (ignored), the tests are lifted out of it into the
 * same folder, and nothing of them goes into the repository, a bundle or dist.
 * The official i386 build is the `build-daily-winetest` job artifact of Wine's
 * own CI (`winetest.exe`), or a mingw i686 cross build of Wine's tree.
 * `--fetch` downloads the latest such artifact into that folder (WINETEST);
 * it is a daily build, so the tests it carries move with Wine's tree, and the
 * build a report names is the one to compare against.
 *
 * The test programs are run directly, as `winetest.exe` itself runs them -- one
 * process per `<dll>_test.exe <test>` -- and each in a child node process of
 * its own: a test that hangs the engine inside a turn is ended from outside, and
 * a host exception is a result rather than the end of the run.
 *
 *     node tools/run/wine-tests.mjs --fetch
 *     node tools/run/wine-tests.mjs ddraw:ddraw7 kernel32:file msvcrt
 *     node tools/run/wine-tests.mjs --preset games --baseline <earlier report.json>
 *
 * A bare library name runs every test its program lists. Options:
 *
 *     --winetest <path>   the winetest.exe to take tests from
 *     --fetch             download winetest.exe first (again, if one is there)
 *     --winetest-url <u>  where --fetch takes it from (WINETEST by default)
 *     --x64               the x86-64 tests: winetest64.exe of the same build, its programs
 *                         kept apart from the i386 ones of the same names
 *     --raw <dir>         everything each test printed, in <dir>/<dll>-<test>.txt: the report
 *                         keeps the failed checks and the last lines
 *     --preset games      the libraries games lean on (PRESETS below)
 *     --preset installers the libraries installers lean on
 *     --timeout <s>       wall seconds per test (default 120)
 *     --jobs <n>          tests run at once (default half the processors)
 *     --failures <n>      failed checks listed per test in the markdown (default 20)
 *     --out <dir>         where report.json and report.md go
 *     --baseline <json>   an earlier report to compare against, before -> after
 *     --gate              with --baseline: exit 1 when a test got worse than the
 *                         baseline says (`regressions`): its status, or a check
 *                         failing that held there
 *     --volume <dir>      a directory of this machine laid on C: before each test:
 *                         a runtime the tests need that is not part of the engine
 *                         (the .NET Framework, for the tests of its libraries)
 *     --cork-config <json>  the translator's settings, over the ones used here
 *     --translate-first <reads>  every block translated before it is run, or a test that runs
 *                         each instruction once judges the interpreter alone. tested: reads
 *                         tested from the start; played: from the first fault on, as a game
 *                         runs. A test run translated for less than TRANSLATED_LEAST fails
 *                         the run, and what was interpreted is told by why
 *     --windows <name>    the Windows the machine is for every test (win2000,
 *                         winxp, win7, win10), over WINDOWS_OF: by default each
 *                         library runs on the Windows its tests are written for
 *     --browser           run each test in a headless browser on WebGPU, through
 *                         tools/run/game.mjs: what a test draws is drawn and
 *                         read back, where in node every read-back is zero, so the
 *                         visual tests (d3d9:visual, ddraw:ddraw7, d3d11) answer
 *                         only here. The program is packed alone as the local
 *                         bundle wine-<dll>. One test at a time unless --jobs says
 *                         otherwise: each run is a browser of its own. The engine and the
 *                         graphics have a worker each, as in the product
 *     --on-page           with --browser: both on the page's own thread instead
 *     --engine <e>        jsc: each test on JavaScriptCore, Safari's engine, in a child of
 *                         Bun's (BUN, or on the PATH) named as Safari is; without it nothing
 *                         is measured, and that is a failure. v8: the arm beside, node under
 *                         the same name, or the bottle's size would differ and not the engine
 *                         alone. The time a test has is 400 s unless --timeout says
 *     --graphics-config <json>  with --browser: the graphics layer's settings, as
 *                         game.mjs takes them (`{"driverRules":"current"}` judges
 *                         Direct3D 8 and 9 by today's drivers, as Wine's tests do)
 *     --gpu-adapter <a>   with --browser: swiftshader (default), the adapter the
 *                         pictures are judged on, or hardware
 */

import { execFileSync, fork, spawn } from 'node:child_process';
import { availableParallelism, tmpdir } from 'node:os';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parsePe, readImports, rvaToFileOffset }
    from '../../modules/core/src/layers/loader/internal/pe.js';
import { listResources, loadString }
    from '../../modules/core/src/layers/loader/internal/resources.js';
import { windowsHaving } from '../../modules/core/src/layers/win32/kernel32/versions.js';
import { runsJavaScriptCore } from '../../modules/core/src/layers/cpu/internal/gc-nudge.js';
import { isMain } from '../lib/common.mjs';
import { parseSettings, settingsOf, settingsText } from '../lib/settings-option.mjs';
import { AS_SAFARI } from './webkit.mjs';

const ROOT = new URL('../../', import.meta.url);
const LOCAL = new URL('to_install/wine-tests/', ROOT);

/** @typedef {'i386' | 'x86-64'} Width  what a test program's process is */

/**
 * The two winetests of Wine's daily CI build, the newest one: the file and where it is, and
 * where its programs go. Both hold a `version_test.exe`, so each width has a folder.
 */
export const WINETEST = Object.freeze({
    i386: winetestBuild('i386', 'winetest.exe', 'extracted/'),
    x64: winetestBuild('x86-64', 'winetest64.exe', 'extracted-x64/'),
});

/** @param {Width} width @param {string} file @param {string} extracted */
function winetestBuild(width, file, extracted){
    return { width, file, extracted, url: 'https://gitlab.winehq.org/wine/wine/-/jobs/artifacts/master/raw/'
        + `${file}?job=build-daily-winetest` };
}

/**
 * The libraries games call into, and the tests of each that exercise what they
 * call; and those an installer leans on, from its packages and cabinets to the
 * shell's file operations, the registry and its security. `null` is every
 * test the library's program lists.
 *
 * @type {Record<string, [string, string[] | null][]>}
 */
export const PRESETS = {
    games: [
        ['ddraw', null],
        ['dsound', null],
        ['d3d8', null],
        ['d3d9', null],
        ['dinput', null],
        ['winmm', null],
        ['kernel32', ['file', 'process', 'sync', 'thread', 'heap', 'virtual', 'locale']],
        ['user32', ['win', 'msg', 'class', 'dialog', 'input']],
        ['gdi32', ['bitmap', 'dc', 'font']],
        ['msvcrt', null],
        ['advapi32', ['registry', 'security']],
        ['ole32', null],
        ['oleaut32', ['typelib', 'vartest']],
    ],
    installers: [
        ['kernel32', null],
        ['advapi32', null],
        ['user32', null],
        ['ole32', null],
        ['oleaut32', null],
        ['msi', null],
        ['setupapi', null],
        ['cabinet', null],
        ['version', null],
        ['shlwapi', null],
        ['shell32', ['shlfileop', 'shellpath', 'shlexec', 'shelllink', 'shlfolder', 'shellole']],
        ['comctl32', ['propsheet', 'progress', 'listview', 'treeview', 'imagelist', 'status',
            'toolbar', 'animate', 'updown', 'tab']],
        ['comdlg32', ['filedlg']],
    ],
};

/**
 * The Windows each library's tests run on when --windows does not say: Wine's
 * tests are written for Windows 7 and later, and that is where most games ran;
 * a library that came with Windows 10 - combase, shcore, the Windows Runtime's -
 * is there only on 10. The gate's baseline is taken this way, so it does not
 * depend on a flag; what a game sees differently on XP is held by the engine's
 * own tests by version.
 */
export const WINDOWS_10_LIBRARIES = new Set(['combase', 'shcore']);

/**
 * By the library's name, and by what its test program imports: one that needs a library or a
 * function newer than Windows 7 does not start there, and would be counted as a gap of ours.
 *
 * @param {string} module
 * @param {{ dll: string, names: (string | null)[] }[]} [imports]  of its test program
 * @returns {import('../../modules/core/src/layers/win32/kernel32/versions.js').WindowsName}
 */
export function windowsOf(module, imports = []){
    return WINDOWS_10_LIBRARIES.has(module) || module.startsWith('windows.')
        ? 'win10' : windowsHaving(imports, 'win7').windows;
}

/** @param {Uint8Array} exe */
const importsOf = exe=>readImports(exe, parsePe(exe, { wide: true })).map(({ dll, entries })=>
    ({ dll, names: entries.map(({ name })=>name) }));

/**
 * @typedef {Object} FailedCheck
 * @property {string} file
 * @property {number} line
 * @property {string} kind     `Test failed`, or a todo that unexpectedly held
 * @property {string} message
 */

/**
 * @typedef {Object} ParsedOutput
 * @property {{ executed: number, todo: number, flaky: number, failures: number,
 *     skipped: number } | null} summary  the program's closing count, when it got there
 * @property {FailedCheck[]} failed
 * @property {number} skips
 * @property {string[]} exceptions   the program's own "unhandled exception" lines
 * @property {string | null} lastSeen  the last check before an exception, as file:line
 * @property {boolean} missingTest   the program has no test of that name
 * @property {string[]} names        the test names a `--list` printed
 */

const SUMMARY = /^([0-9a-f]+):(\S+?):[0-9.]* (\d+) tests executed \((\d+) marked as todo, (?:(\d+) as flaky, )?(\d+) failures?\), (\d+) skipped\./;
/** The identifier the engine gives the first process, the one a test runs in. */
const MAIN_PROCESS = 0x1000;
const CHECK = /^(.+?):(\d+):[0-9.]* (Test failed|Test succeeded inside todo block|Test succeeded inside flaky todo block): (.*)$/;
const SKIPPED = /^(.+?):(\d+):[0-9.]* Tests skipped: /;
const EXCEPTION = /^[0-9a-f]+:\S+?:[0-9.]* unhandled exception [0-9a-f]{8} at /;
const LAST_SEEN = /^(.+?):(\d+): this is the last test seen before the exception/;

/**
 * Reads what a test program printed.
 *
 * The text is taken whole rather than as it arrived: the program's standard
 * output is unbuffered, so one line reaches the host as several writes.
 *
 * @param {string} text
 * @param {string} [test]  whose closing count to take, when a child process of
 *     the test printed one of its own
 * @param {number} [mainProcess]  the identifier of the process the test runs
 *     in: a child runs the same test under the same name, and its closing
 *     count is never the test's, even when the test itself never got to its own
 * @returns {ParsedOutput}
 */
export function parseOutput(text, test, mainProcess){
    /** @type {ParsedOutput} */
    const parsed = { summary: null, failed: [], skips: 0, exceptions: [], lastSeen: null,
        missingTest: false, names: [] };
    let listing = false;
    for (const raw of text.split('\n'))
    {
        const line = raw.replace(/\r$/, '');
        if (listing)
        {
            const name = line.trim();
            if (/^\S+$/.test(name))
            {
                parsed.names.push(name);
                continue;
            }
            listing = false;
        }
        if (line.startsWith('Valid test names:'))
        {
            listing = true;
            continue;
        }
        const summary = SUMMARY.exec(line);
        if (summary && mainProcess !== undefined && parseInt(summary[1], 16) !== mainProcess)
        {
            continue;
        }
        if (summary && (test === undefined || summary[2] === test || parsed.summary === null))
        {
            parsed.summary = {
                executed: Number(summary[3]),
                todo: Number(summary[4]),
                flaky: Number(summary[5] ?? 0),
                failures: Number(summary[6]),
                skipped: Number(summary[7]),
            };
            continue;
        }
        const check = CHECK.exec(line);
        if (check)
        {
            parsed.failed.push({ file: check[1], line: Number(check[2]), kind: check[3],
                message: check[4] });
            continue;
        }
        if (SKIPPED.test(line))
        {
            parsed.skips++;
            continue;
        }
        if (EXCEPTION.test(line))
        {
            parsed.exceptions.push(line);
            continue;
        }
        const lastSeen = LAST_SEEN.exec(line);
        if (lastSeen)
        {
            parsed.lastSeen = `${lastSeen[1]}:${lastSeen[2]}`;
            continue;
        }
        if (/^Fatal: test '.*' does not exist\./.test(line))
        {
            parsed.missingTest = true;
        }
    }
    return parsed;
}

/** Copies of a line kept, and copies in a row of a program that prints nothing else. */
const COPIES_KEPT = 100;
const COPIES_SPUN = 5000;
/** The most lines a round of a loop's prints is told by. */
const ROUND = 4;
/** Where a line that does not end is taken for one: joined and read anew at each print, it costs
 * the square of its length. */
const LINE_MOST = 4096;

/**
 * What a program prints, as it is kept: lines that come round and round, past `COPIES_KEPT`
 * times, are counted and not kept. One line 2.8 million times over was 9 GB in the runner, and
 * the system ended a program beside it.
 *
 * @param {(line: string) => void} spins  told once, of the line a program does nothing but print
 */
export function createTranscript(spins){
    /** The lines before, the last first, and how many in a row each is as the one so far back. */
    const before = /** @type {string[]} */ ([]);
    const same = new Array(ROUND).fill(0);
    let rest = '';
    let left = 0;
    let told = false;
    const note = ()=>{
        const said = left > 0 ? `[${left} more lines as these before, not kept]\n` : '';
        left = 0;
        return said;
    };
    /** @param {string} line */
    const kept = line=>{
        let rounds = 0;
        for (let back = 0; back < ROUND; back++)
        {
            same[back] = before[back] === line ? same[back] + 1 : 0;
            rounds = Math.max(rounds, same[back] / (back + 1));
        }
        before.unshift(line);
        before.length = Math.min(before.length, ROUND);
        if (rounds >= COPIES_SPUN && !told)
        {
            told = true;
            spins(line);
        }
        if (rounds >= COPIES_KEPT)
        {
            left++;
            return '';
        }
        return `${note()}${line}\n`;
    };
    return {
        /** What of `text` is kept: whole lines, the last once it ends. @param {string} text */
        write(text){
            const lines = (rest + text).split('\n');
            rest = /** @type {string} */ (lines.pop());
            if (rest.length > LINE_MOST)
            {
                lines.push(rest);
                rest = '';
            }
            return lines.map(kept).join('');
        },
        /** What is left as the program ends. */
        end: ()=>note() + rest,
    };
}

/**
 * @typedef {Object} ChildResult
 * @property {string} output
 * @property {number | null} exitCode
 * @property {{ reason: string, message: string, code?: string, stack?: string,
 *     trace?: string } | null} error
 * @property {boolean} killed    ended from outside after the wall budget
 * @property {string | null} died  how the child process ended, when it ended unasked
 * @property {string | null} [spins]  the line it did nothing but print, and was stopped for
 * @property {number} wallMs
 * @property {string[]} unimplemented
 * @property {string[]} divergences
 * @property {string[]} missing
 * @property {string[]} unresolved
 * @property {number | null} [translated]  the share of its instructions run translated
 * @property {Record<string, number> | null} [interpreted]  with --translate-first: instructions
 *     the translator refused, by why
 */

/** The exit codes of a process the system refused to start (0xC0000135, 0xC0150002). */
const NOT_STARTED = new Set([0xc0000135, 0xc0150002, 0xc0000135 | 0, 0xc0150002 | 0]);

/**
 * The class of one run's result.
 *
 * `engine-crash` is the engine failing in itself -- a host exception, a child
 * process that died -- as against the guest failing in a way Windows would
 * have shown too. A guest fault the engine stopped on is `guest-fault`: on
 * Windows the program's own filter would have printed it and ended the
 * process. `unimplemented` is a call into an import with no implementation.
 * `not-loaded` is a program the system refused to start: its manifest names a
 * side-by-side assembly the machine does not have, or a library it imports is
 * nowhere (STATUS_DLL_NOT_FOUND, STATUS_SXS_CANT_GEN_ACTCTX as its exit code).
 * `spinning` is a program stopped for printing the same over and over (`createTranscript`).
 * `empty` is a program that got to its closing count having checked nothing:
 * every check skipped (a library or class it looks for is not there) or none
 * compiled in. It is not a pass - nothing was held to Windows.
 *
 * @param {ChildResult} result
 * @param {ParsedOutput} parsed
 * @returns {string}
 */
export function classify(result, parsed){
    if (result.spins)
    {
        return 'spinning';
    }
    if (result.killed)
    {
        return 'timeout';
    }
    if (result.died !== null)
    {
        return 'engine-crash';
    }
    if (result.error)
    {
        switch (result.error.reason)
        {
            case 'runaway':
                return 'timeout';
            case 'deadlock':
            case 'no-threads':
                return 'deadlock';
            case 'side-by-side':
                return 'not-loaded';
            case 'guest-fault':
                // A call into a function nobody wrote stops the machine rather
                // than answering wrongly: a gap, not a wrong answer.
                return /^unimplemented import /.test(result.error.message)
                    ? 'unimplemented' : 'guest-fault';
            default:
                return result.error.code === 'GUEST_FAULT' ? 'guest-fault' : 'engine-crash';
        }
    }
    if (parsed.exceptions.length > 0)
    {
        return 'guest-exception';
    }
    if (parsed.missingTest)
    {
        return 'no-such-test';
    }
    if (!parsed.summary)
    {
        return NOT_STARTED.has(result.exitCode ?? 0) ? 'not-loaded' : 'no-summary';
    }
    if (parsed.summary.failures > 0)
    {
        return 'fail';
    }
    return parsed.summary.executed > 0 ? 'pass' : 'empty';
}

/**
 * @typedef {Object} TestReport
 * @property {string} module
 * @property {string} test
 * @property {string} status
 * @property {number | null} executed
 * @property {number} failures   the closing count, or the failed checks seen before the end
 * @property {number | null} todo
 * @property {number} skipped
 * @property {number | null} exitCode
 * @property {number} wallMs
 * @property {FailedCheck[]} failed
 * @property {string[]} exceptions
 * @property {string | null} lastSeen
 * @property {ChildResult['error']} error
 * @property {string | null} died
 * @property {string | null} spins
 * @property {string[]} unimplemented
 * @property {string[]} divergences
 * @property {string[]} missing
 * @property {number | null} translated  the share of its instructions run translated
 * @property {Record<string, number> | null} interpreted  what the translator refused, by why
 * @property {string} tail       the last lines the program printed
 * @property {string} [windows]  the Windows the machine was
 */

/**
 * @param {string} module @param {string} test @param {ChildResult} result
 * @param {number | null} [mainProcess]  the test's process, null where not known: a run in
 *     a browser numbers its processes as the page does, and is read without one
 * @returns {TestReport}
 */
export function summarise(module, test, result, mainProcess = MAIN_PROCESS){
    const parsed = parseOutput(result.output, test, mainProcess ?? undefined);
    const status = classify(result, parsed);
    return {
        module,
        test,
        status,
        executed: parsed.summary?.executed ?? null,
        failures: parsed.summary?.failures ?? parsed.failed.length,
        todo: parsed.summary?.todo ?? null,
        skipped: parsed.summary?.skipped ?? parsed.skips,
        exitCode: result.exitCode,
        wallMs: Math.round(result.wallMs),
        failed: parsed.failed,
        exceptions: parsed.exceptions,
        lastSeen: parsed.lastSeen,
        error: result.error,
        died: result.died,
        spins: result.spins ?? null,
        unimplemented: result.unimplemented,
        divergences: result.divergences,
        missing: result.missing,
        translated: result.translated ?? null,
        interpreted: result.interpreted ?? null,
        tail: result.output.split('\n').slice(-12).join('\n'),
    };
}

/** The runs that got to the program's closing count. */
const FINISHED = new Set(['pass', 'fail', 'empty']);

/**
 * What every test asks for and is meant not to find: the name a test looks up
 * to tell Wine from Windows. Its absence is what makes it hold us to Windows.
 */
const EXPECTED_MISSING = new Set(['ntdll.dll!wine_server_call']);

/**
 * Finds `<module>_test.exe` among winetest's resources.
 *
 * @param {Uint8Array} winetest @param {string} module
 * @returns {Promise<Uint8Array | null>}
 */
export async function extractTest(winetest, module){
    const image = parsePe(winetest, { wide: true });
    const wanted = `${module}_test.exe`.toUpperCase();
    const found = listResources(winetest, image)
        .find(entry=>entry.typeName === 'TESTRES' && String(entry.name).toUpperCase() === wanted);
    if (!found)
    {
        return null;
    }
    const at = rvaToFileOffset(image, found.rva);
    return winetest.slice(at, at + found.size);
}

/**
 * The build the tests came from, as winetest names it (string resource 1).
 *
 * @param {Uint8Array} winetest
 * @returns {Promise<string | null>}
 */
async function buildId(winetest){
    return loadString(winetest, parsePe(winetest, { wide: true }), 1);
}

/**
 * The width of a winetest's own programs, which are built as it is.
 *
 * @param {Uint8Array} winetest
 * @returns {Promise<Width>}
 */
export async function widthOf(winetest){
    return parsePe(winetest, { wide: true }).bits === 64 ? 'x86-64' : 'i386';
}

/**
 * Refuses a winetest of the other width than asked for: its programs would lie in the
 * other's folder under the same names, and a later run would start them.
 *
 * @param {string} path @param {Width} found @param {{ width: Width }} asked
 */
export function checkPackage(path, found, asked){
    if (found !== asked.width)
    {
        throw new Error(`wine-tests: ${path} holds ${found} tests, not ${asked.width} ones: run`
            + ` ${found === 'i386' ? 'without' : 'with'} --x64`);
    }
}

/**
 * The width of a baseline, refused where it is not the run's. A report from before they
 * said it is i386: the tool opened no other.
 *
 * @param {{ width?: Width }} baseline @param {Width} width
 * @returns {Width}
 */
export function baselineWidth(baseline, width){
    const its = baseline.width ?? 'i386';
    if (its !== width)
    {
        throw new Error(`wine-tests: the baseline ${baseline.width ? `is of ${its}`
            : `says no width and is taken as ${its}`}, this run is ${width}`);
    }
    return its;
}

/**
 * Refuses a node the project does not run on: its answers are another engine's.
 *
 * @param {string} version @param {string} wanted  package.json's `engines.node`
 */
export function checkNode(version, wanted){
    const least = /^>=(\d+)$/.exec(wanted)?.[1];
    if (least === undefined)
    {
        throw new Error(`wine-tests: package.json asks for node ${wanted},`
            + ' which cannot be read here');
    }
    if (parseInt(version, 10) < Number(least))
    {
        throw new Error(`wine-tests: this is node ${version}, and package.json asks for ${wanted}`);
    }
}

/**
 * Every file under a directory of this machine, at its place under a guest
 * directory: what `--volume` lays on C: before a test runs.
 *
 * @param {string} host @param {string} guest
 * @returns {Promise<{ path: string, bytes: Uint8Array }[]>}
 */
async function filesUnder(host, guest){
    const { readdir, stat } = await import('node:fs/promises');
    /** @type {{ path: string, bytes: Uint8Array }[]} */
    const out = [];
    for (const name of await readdir(host))
    {
        const path = join(host, name);
        if ((await stat(path)).isDirectory())
        {
            out.push(...await filesUnder(path, `${guest}\\${name}`));
        }
        else
        {
            out.push({ path: `${guest}\\${name}`, bytes: new Uint8Array(await readFile(path)) });
        }
    }
    return out;
}

/**
 * One test program, in this process: what runs in the child.
 *
 * Everything the program prints goes to the parent as it is printed, so a
 * run ended from outside still reports how far it got.
 *
 * @param {string} exePath @param {string} test
 * @param {{ timeout: number, corkConfig: any, volume?: string, windows?: string,
 *     engine?: 'jsc' | 'v8' }} settings
 */
async function runChild(exePath, test, settings){
    const send = (/** @type {any} */ message)=>new Promise(resolve=>{
        process.send?.(message, undefined, {}, ()=>resolve(undefined));
    });
    const transcript = createTranscript(line=>{
        void send({ type: 'spins', line });
    });
    /** @param {string} text */
    const tell = text=>{
        text === '' || void send({ type: 'output', text });
    };
    const { createApp } = await import('../../modules/core/src/app.js');
    const executable = new Uint8Array(await readFile(exePath));
    const name = exePath.split(/[\\/]/).pop() ?? 'test.exe';
    const imagePath = `C:\\winetest\\${name}`;

    /** @type {Set<string>} */
    const unimplemented = new Set();
    /** @type {Set<string>} */
    const divergences = new Set();
    /** @type {Set<string>} */
    const missing = new Set();
    const began = performance.now();
    /** @type {any} */
    let app = null;
    /** @type {number | null} */
    let exitCode = null;
    /** @type {any} */
    let error = null;
    try
    {
        settings.engine && holdEngine(settings.engine, runsJavaScriptCore());
        app = await createApp({
            executable,
            imagePath,
            commandLine: test === '' ? `"${imagePath}"` : `"${imagePath}" ${test}`,
            // The program on its own volume, where GetModuleFileName says it is:
            // a test that reads its own resources or copies itself opens it.
            files: [{ path: imagePath, bytes: executable },
                ...settings.volume ? await filesUnder(settings.volume, 'C:') : []],
            // The run's first process is numbered at random otherwise, and
            // the test's own closing count is told from a child's by it.
            processId: MAIN_PROCESS,
            cork: { config: { feed: 'slice', timings: true,
                worker: true, ...await translatorOf(settings), ...settings.corkConfig } },
            storage: null,
            ...settings.windows ? { windows: /** @type {any} */ (settings.windows) } : {},
        });
        app.attachLog((/** @type {number} */ _stream, /** @type {string} */ text)=>
            tell(transcript.write(text)));
        app.on('unimplemented', (/** @type {any} */ payload)=>unimplemented.add(payload.import));
        // A loss too: a region left to the interpreter is one, and a run judged by it is not what
        // it says it is.
        for (const [event, said] of /** @type {const} */ ([['divergence', ''], ['loss', 'LOST: ']]))
        {
            app.on(event, (/** @type {any} */ payload)=>
                divergences.add(`${said}${payload.api}: ${payload.detail}`));
        }
        app.on('resolved', (/** @type {any} */ asked)=>{
            if (asked.found === 0)
            {
                missing.add(`${asked.module}!${asked.name}`);
            }
        });
        exitCode = await app.run({ maxTurns: Number.MAX_SAFE_INTEGER,
            timeoutMs: settings.timeout * 1000 });
    }
    catch (e){
        const thrown = /** @type {any} */ (e);
        error = {
            reason: thrown.reason ?? 'create',
            message: String(thrown.message ?? thrown),
            code: thrown.code,
            stack: String(thrown.stack ?? '').split('\n').slice(0, 12).join('\n'),
            trace: thrown.traceText,
        };
    }
    tell(transcript.end());
    const accounts = settings.corkConfig.emitRust === 'alone' ? await app?.debug.accounts() : null;
    const mixed = notAlone(settings.corkConfig, accounts);
    if (mixed !== null)
    {
        error ??= { reason: 'emitter', message: mixed };
    }
    else if (accounts?.sum.emitters.taken.regions === 0)
    {
        divergences.add(`emitRust: ${test || name} translated nothing, and says nothing of it`);
    }
    // Waited for: the process exits next, and a message still in the channel
    // when it does is lost.
    const cork = app?.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'cpu')
        ?.metrics?.cork;
    await send({
        type: 'done',
        exitCode,
        error,
        wallMs: performance.now() - began,
        unimplemented: [...unimplemented],
        divergences: [...divergences],
        missing: [...missing],
        unresolved: app?.image?.unresolved ?? [],
        translated: cork?.translatedShare ?? null,
        interpreted: cork?.interpretedFirst ?? null,
    });
    try
    {
        await app?.dispose();
    }
    catch {
        // Disposing a machine that failed can fail again, and the result is sent.
    }
    process.exit(0);
}

/**
 * The translator's worker as the run is given it: the engine's own choice by its settings, asked
 * for by nobody, or under Safari's name the same choice behind it.
 * @param {{ corkConfig: any, engine?: 'jsc' | 'v8' }} settings
 * @returns {Promise<{ emitRust?: unknown, workerUrl?: string }>}
 */
export async function translatorOf({ corkConfig, engine }){
    if (!engine)
    {
        return {};
    }
    const { translatorWorkerUrl } = /** @type {any} */ (
        await import('../../modules/cork/src/index.js'));
    // Unsaid, the one a page's run has.
    const { emitRust = 'alone' } = corkConfig;
    process.env.SAFARI_TRANSLATOR = translatorWorkerUrl(emitRust);
    return { emitRust, workerUrl: new URL('tools/run/safari-name.worker.mjs', ROOT).href };
}

/**
 * Why a run asked for the Rust emitter alone is not one, null where it is: what the JavaScript
 * took, or that nobody counted. Every process of the run's and each executor's.
 * @param {{ emitRust?: unknown }} corkConfig @param {any} accounts  `app.debug.accounts()`
 */
export function notAlone({ emitRust }, accounts){
    if (emitRust !== 'alone')
    {
        return null;
    }
    const silent = (accounts?.processes ?? []).flatMap((/** @type {any} */ one)=>
        [one, ...one.executors ?? []]).find((/** @type {any} */ one)=>one.why);
    const { emitters } = accounts?.sum ?? {};
    if (!emitters || silent)
    {
        return `the Rust emitter was asked for alone, and who emitted is not measured${
            silent ? ` (${silent.why})` : ': this engine counts no emitters'}`;
    }
    const { left, taken } = emitters;
    return left.regions === 0 ? null : 'the Rust emitter was asked for alone, and the JavaScript'
        + ` emitted ${left.regions} regions, the Rust ${taken.regions}`;
}

/**
 * How a child is started for `--engine`, node's own way without one.
 * @param {'jsc' | 'v8' | undefined} engine
 * @returns {{ execPath?: string, execArgv?: string[], env?: NodeJS.ProcessEnv }}
 */
export function onEngine(engine){
    const preload = fileURLToPath(new URL('tools/run/safari-name.preload.mjs', ROOT));
    return !engine ? {} : engine === 'v8' ? { execArgv: ['--import', pathToFileURL(preload).href] }
        : { execPath: process.env.BUN ?? 'bun', execArgv: ['--preload', preload],
            env: { ...process.env, ...AS_SAFARI } };
}

/**
 * Refuses a child that is not on the engine asked for, or whose engine does not take it for
 * Safari: it would answer for something else. @param {'jsc' | 'v8'} engine @param {boolean} safari
 */
export function holdEngine(engine, safari){
    const on = 'bun' in process.versions ? 'jsc' : 'v8';
    if (on !== engine || !safari)
    {
        throw new Error(`--engine ${engine}: not measured, this is ${on}${
            safari ? '' : ' and not named as Safari'}`);
    }
}

/** Whether translated code ran in any: on the interpreter alone an engine's own are not seen.
 * @param {{ translated: number | null }[]} tests */
export const translatedOn = tests=>tests.some(({ translated })=>(translated ?? 0) > 0.5);

/**
 * The least share of a test's instructions run translated that judges the translator: of 94 tests
 * of five libraries the least had 99.90 %, where without the arm msvcrt:printf had none.
 */
export const TRANSLATED_LEAST = 0.99;

/**
 * The tests asked to be run translated from the first block that were not: `interpreted` is null
 * where the engine does not know the setting. A test that said nothing of itself is not of them,
 * its own status says so.
 *
 * @param {Pick<TestReport, 'module' | 'test' | 'translated' | 'interpreted' | 'error'
 *     | 'died'>[]} tests
 * @returns {string[]}
 */
export const notTranslated = tests=>tests
    .filter(({ translated, died })=>translated !== null && died === null)
    .filter(({ translated, interpreted })=>interpreted === null
        || /** @type {number} */ (translated) < TRANSLATED_LEAST)
    .map(({ module, test, translated, interpreted })=>`${module}:${test} ran ${
        (100 * /** @type {number} */ (translated)).toFixed(1)} % translated, ${
        interpreted === null ? 'and the engine does not know translateFirst'
            : `interpreted ${Object.entries(interpreted).sort((a, b)=>b[1] - a[1]).slice(0, 3)
                .map(([why, count])=>`${count} for ${why}`).join(', ')}`}`);

/**
 * Runs one test program in a child process and waits for its result.
 *
 * @param {string} exePath @param {string} test
 * @param {{ timeout: number, corkConfig: object, engine?: 'jsc' | 'v8' }} settings
 * @returns {Promise<ChildResult>}
 */
export function runInChild(exePath, test, settings){
    return new Promise(resolve=>{
        const began = performance.now();
        const child = fork(fileURLToPath(import.meta.url),
            ['--child', exePath, test === '' ? '--' : test, JSON.stringify(settings)],
            { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], ...onEngine(settings.engine) });
        let output = '';
        let stderr = '';
        /** @type {any} */
        let done = null;
        let killed = false;
        /** @type {string | null} */
        let spins = null;
        // The engine's own budget comes first and reports where the guest stood;
        // this one is for a turn that never returns to look at the clock.
        const timer = setTimeout(()=>{
            killed = true;
            child.kill('SIGKILL');
        }, (settings.timeout + 30) * 1000);
        child.stderr?.on('data', chunk=>{
            stderr = (stderr + chunk).slice(-4000);
        });
        child.on('message', (/** @type {any} */ message)=>{
            if (message.type === 'output')
            {
                output += message.text;
            }
            else if (message.type === 'spins')
            {
                spins = message.line;
                child.kill('SIGKILL');
            }
            else if (message.type === 'done')
            {
                done = message;
            }
        });
        child.on('exit', (code, signal)=>{
            clearTimeout(timer);
            resolve({
                output,
                exitCode: done?.exitCode ?? null,
                error: done?.error ?? null,
                killed,
                spins,
                died: done || killed || spins !== null ? null : `child exited ${signal ?? code}: `
                    + stderr.trim().split('\n').slice(-8).join('\n'),
                wallMs: done?.wallMs ?? performance.now() - began,
                unimplemented: done?.unimplemented ?? [],
                divergences: done?.divergences ?? [],
                missing: done?.missing ?? [],
                unresolved: done?.unresolved ?? [],
                translated: done?.translated ?? null,
                interpreted: done?.interpreted ?? null,
            });
        });
    });
}

/**
 * Packs a test program alone as the bundle `wine-<module>`, which game.mjs
 * starts. Bundles are local, as winetest is.
 *
 * @param {string} module @param {string} exePath @param {boolean} x64
 * @returns {string} the bundle's id
 */
function packTest(module, exePath, x64){
    const id = `wine-${module}${x64 ? '-x64' : ''}`;
    const directory = mkdtempSync(join(tmpdir(), `${id}-`));
    try
    {
        copyFileSync(exePath, join(directory, `${module}_test.exe`));
        execFileSync(process.execPath, [fileURLToPath(new URL('tools/bundles/make-btl.mjs', ROOT)), 'pack',
            directory, id, `--entry=${module}_test.exe`], { cwd: fileURLToPath(ROOT),
            stdio: 'ignore' });
    }
    finally
    {
        rmSync(directory, { recursive: true, force: true });
    }
    return id;
}

/**
 * @typedef {{ timeout: number, adapter: string, onPage: boolean, graphicsConfig?: object }}
 *     BrowserSettings
 */
/**
 * What game.mjs is given to run one test.
 *
 * @param {string} bundle @param {string} module @param {string} test
 * @param {BrowserSettings} settings @param {string} output  Where its text is written.
 */
export function gameArguments(bundle, module, test, settings, output){
    return [
        bundle,
        '--entry', `${module}_test.exe`,
        '--command-line', `"C:\\App\\${module}_test.exe" ${test}`.trimEnd(),
        // The engine starts on shared memory alone, which an isolated page has.
        ...settings.onPage ? [] : ['--worker', '--graphics-worker'],
        '--coi', '--wait', String(settings.timeout), '--output', output,
        ...settings.adapter === 'hardware' ? []
            : ['--chrome-flag', '--use-webgpu-adapter=swiftshader'],
        ...settings.graphicsConfig
            ? ['--graphics-config', settingsText(settings.graphicsConfig)] : [],
    ];
}

/**
 * One test in a headless browser, through game.mjs: the program's output as it
 * printed it, and the run's end read off the report's `stopped:` line.
 *
 * @param {string} bundle @param {string} module @param {string} test
 * @param {BrowserSettings} settings
 * @returns {Promise<ChildResult>}
 */
function runInBrowser(bundle, module, test, settings){
    return new Promise(resolve=>{
        const began = performance.now();
        const output = join(tmpdir(), `${bundle}-${test || 'all'}-${process.pid}-`
            + `${Math.round(began)}.txt`);
        const child = spawn(process.execPath, [
            fileURLToPath(new URL('tools/run/game.mjs', ROOT)),
            ...gameArguments(bundle, module, test, settings, output),
        ], { cwd: fileURLToPath(ROOT), stdio: ['ignore', 'pipe', 'pipe'] });
        let printed = '';
        // The report's path is caught as it goes by: the program's own output
        // printed after it is often more than the tail kept.
        let reportLine = '';
        let partial = '';
        child.stdout.on('data', chunk=>{
            printed = (printed + chunk).slice(-20000);
            const lines = (partial + chunk).split('\n');
            partial = lines.pop() ?? '';
            reportLine = lines.find(line=>/^report:\s+\S/.test(line)) ?? reportLine;
        });
        child.stderr.on('data', chunk=>{
            printed = (printed + chunk).slice(-20000);
        });
        let killed = false;
        const timer = setTimeout(()=>{
            killed = true;
            child.kill('SIGKILL');
        }, (settings.timeout + 120) * 1000);
        child.on('exit', (code, signal)=>{
            clearTimeout(timer);
            const reportPath = /^report:\s+(.+\.txt)\s*$/.exec(reportLine || partial)?.[1]
                ?? /^report:\s+(.+\.txt)\s*$/m.exec(printed)?.[1];
            const report = reportPath && existsSync(reportPath)
                ? readFileSync(reportPath, 'latin1') : '';
            const stopped = /^stopped: (.*)$/m.exec(report)?.[1] ?? null;
            const exited = stopped ? /^exited with (\d+)$/.exec(stopped) : null;
            let spins = /** @type {string | null} */ (null);
            const transcript = createTranscript(line=>{
                spins = line;
            });
            const text = existsSync(output)
                ? transcript.write(readFileSync(output, 'latin1')) + transcript.end() : '';
            rmSync(output, { force: true });
            resolve({
                output: text,
                spins,
                exitCode: exited ? Number(exited[1]) | 0 : null,
                error: stopped && !exited
                    ? { reason: 'host', message: `${stopped} (${reportPath})` } : null,
                killed,
                died: report ? null : `game.mjs exited ${signal ?? code} with no report: `
                    + printed.trim().split('\n').slice(-8).join('\n'),
                wallMs: performance.now() - began,
                unimplemented: [],
                divergences: [],
                missing: [],
                unresolved: [],
            });
        });
    });
}

/** @param {string[]} argv */
export function parseArgs(argv){
    /** @param {string} flag @param {string | undefined} [fallback] */
    const value = (flag, fallback)=>{
        const at = argv.indexOf(flag);
        return at === -1 ? fallback : argv[at + 1];
    };
    const flags = new Set(['--winetest', '--preset', '--timeout', '--jobs', '--failures', '--out',
        '--baseline', '--cork-config', '--winetest-url', '--gpu-adapter', '--graphics-config',
        '--volume', '--windows', '--raw', '--engine', '--translate-first']);
    /** @type {string[]} */
    const specs = [];
    for (let i = 0; i < argv.length; i++)
    {
        if (flags.has(argv[i]))
        {
            i++;
        }
        else if (!argv[i].startsWith('--'))
        {
            specs.push(argv[i]);
        }
    }
    const build = argv.includes('--x64') ? WINETEST.x64 : WINETEST.i386;
    const engine = value('--engine');
    if (argv.includes('--engine') && !['jsc', 'v8'].includes(engine ?? '')
        || engine && argv.includes('--browser'))
    {
        throw new Error('--engine is jsc or v8, and not with --browser, which has its own');
    }
    if (argv.includes('--on-page') && !argv.includes('--browser'))
    {
        throw new Error('--on-page is where --browser runs the engine');
    }
    const reads = value('--translate-first');
    if (argv.includes('--translate-first') && (!['tested', 'played'].includes(reads ?? '')
        || argv.includes('--browser')))
    {
        throw new Error('--translate-first is tested or played, and not with --browser');
    }
    return {
        build,
        winetest: value('--winetest', fileURLToPath(new URL(build.file, LOCAL))),
        fetch: argv.includes('--fetch'),
        winetestUrl: value('--winetest-url', build.url),
        preset: value('--preset'),
        engine: /** @type {'jsc' | 'v8' | undefined} */ (engine),
        timeout: Number(value('--timeout', engine ? '400' : '120')),
        browser: argv.includes('--browser'),
        onPage: argv.includes('--on-page'),
        adapter: value('--gpu-adapter', 'swiftshader') ?? 'swiftshader',
        jobs: Number(value('--jobs', argv.includes('--browser') ? '1'
            : String(Math.max(1, Math.floor(availableParallelism() / 2))))),
        failures: Number(value('--failures', '20')),
        out: value('--out'),
        raw: value('--raw'),
        baseline: value('--baseline'),
        gate: argv.includes('--gate'),
        translateFirst: reads !== undefined,
        corkConfig: { ...reads === undefined ? {} : { translateFirst: true,
            ...reads === 'played' ? { checkReads: null } : {} },
        ...settingsOf(argv, '--cork-config') },
        volume: value('--volume'),
        windows: value('--windows'),
        graphicsConfig: settingsOf(argv, '--graphics-config') ?? undefined,
        specs,
    };
}

/**
 * Downloads winetest.exe, into a file beside the destination first so that an
 * interrupted download never stands in for the program.
 *
 * @param {string} url @param {string} destination
 */
async function download(url, destination){
    console.log(`downloading ${url}`);
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok)
    {
        throw new Error(`${url}: HTTP ${response.status} -- the CI artifact may have expired;`
            + ' pass another with --winetest-url');
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    // A page saying the artifact is gone is not a program.
    if (bytes.length < 1 << 20 || bytes[0] !== 0x4d || bytes[1] !== 0x5a)
    {
        throw new Error(`${url}: answered ${bytes.length} bytes that are not a Windows program`);
    }
    await mkdir(new URL('./', pathToFileURL(destination)), { recursive: true });
    const partial = `${destination}.partial`;
    await writeFile(partial, bytes);
    await rename(partial, destination);
    const build = await buildId(bytes);
    console.log(`${destination}: ${bytes.length} bytes, build ${build ?? 'unknown'}`);
}

/**
 * Runs `jobs` tasks at a time, in order of starting.
 *
 * @template T
 * @param {(() => Promise<T>)[]} tasks @param {number} jobs
 * @returns {Promise<T[]>}
 */
async function pool(tasks, jobs){
    /** @type {T[]} */
    const results = new Array(tasks.length);
    let next = 0;
    const worker = async()=>{
        while (next < tasks.length)
        {
            const index = next++;
            results[index] = await tasks[index]();
        }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, tasks.length) }, worker));
    return results;
}

/** @param {string} text */
const cell = text=>text.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/**
 * The comparison of one test against the same test in an earlier report.
 *
 * @param {TestReport} now @param {TestReport | undefined} before
 * @returns {string}
 */
function compared(now, before){
    if (!before)
    {
        return 'new';
    }
    const status = before.status === now.status ? now.status : `${before.status} -> ${now.status}`;
    return `${status}, ${before.failures} -> ${now.failures}`;
}

/**
 * How a test ended, best first: a pass, failed checks, nothing checked, then a
 * run that did not finish. A test that checked something and now checks
 * nothing has lost what it held, and is worse.
 */
const STATUS_RANK = { pass: 0, fail: 1, empty: 2 };

/**
 * A failed check as it is told from another across runs and Wine builds: its
 * file and message, the numbers in the message (addresses, counts, values that
 * move run to run) taken out; the line moves with Wine's tree.
 *
 * @param {FailedCheck} check
 */
const checkKey = check=>`${check.file}: ${check.message.replace(/0x[0-9a-f]+|\d+/gi, '#')}`;

/**
 * What got worse since `baseline`, one line each: a test whose run ended
 * worse (a pass that fails, a test that ran to its end and now does not), and
 * a test with a failed check the baseline's run did not have. A test the
 * baseline did not run is new, not worse; fewer failures are not reported.
 *
 * @param {{ tests: TestReport[] }} report @param {{ tests: TestReport[] }} baseline
 * @returns {string[]}
 */
export function regressions(report, baseline){
    /** @param {TestReport} t */
    const key = t=>`${t.module}:${t.test}`;
    /** @param {string} status */
    const rank = status=>STATUS_RANK[/** @type {keyof STATUS_RANK} */ (status)] ?? 3;
    const before = new Map(baseline.tests.map(t=>[key(t), t]));
    /** @type {string[]} */
    const worse = [];
    for (const test of report.tests)
    {
        const was = before.get(key(test));
        if (!was)
        {
            continue;
        }
        // A test that stops loading has lost everything it checked, from any
        // status; one that did not load before and still does not is the same.
        if (rank(test.status) > rank(was.status)
            || (test.status === 'not-loaded' && was.status !== 'not-loaded'))
        {
            worse.push(`${key(test)}: ${was.status} -> ${test.status}`);
        }
        const held = new Set(was.failed.map(checkKey));
        const fresh = test.failed.filter(check=>!held.has(checkKey(check)));
        if (fresh.length > 0)
        {
            const [first] = fresh;
            worse.push(`${key(test)}: ${fresh.length} failed check(s) the baseline did not have,`
                + ` first ${first.file}:${first.line}: ${first.message}`);
        }
    }
    return worse;
}

/**
 * @param {{ build: string | null, width: Width, started: string, tests: TestReport[] }} report
 * @param {{ failures: number, baseline: { tests: TestReport[] } | null }} options
 * @returns {string}
 */
export function markdown(report, { failures, baseline }){
    /** @param {TestReport} t */
    const key = t=>`${t.module}:${t.test}`;
    const earlier = new Map((baseline?.tests ?? []).map(t=>[key(t), t]));
    const lines = [
        `# Wine conformance tests under Bottlify`,
        '',
        `Tests from Wine build ${report.build ?? 'unknown'}, ${report.width},`
            + ` started ${report.started}.`,
        '',
    ];

    /** @type {Map<string, TestReport[]>} */
    const byModule = new Map();
    for (const test of report.tests)
    {
        byModule.set(test.module, [...byModule.get(test.module) ?? [], test]);
    }
    lines.push('## By library', '');
    lines.push(`| library | tests | pass | executed | failures | todo | skipped | not finished |${
        baseline ? ' failures before |' : ''}`);
    lines.push(`|---|---|---|---|---|---|---|---|${baseline ? '---|' : ''}`);
    for (const [module, tests] of byModule)
    {
        const sum = (/** @type {(t: TestReport) => number} */ pick)=>tests
            .reduce((total, t)=>total + pick(t), 0);
        const failedBefore = tests.map(t=>earlier.get(key(t)))
            .reduce((total, t)=>total + (t?.failures ?? 0), 0);
        const unfinished = tests.filter(t=>!FINISHED.has(t.status));
        lines.push(`| ${module} | ${tests.length} | ${tests.filter(t=>t.status === 'pass').length}`
            + ` | ${sum(t=>t.executed ?? 0)} | ${sum(t=>t.failures)} | ${sum(t=>t.todo ?? 0)}`
            + ` | ${sum(t=>t.skipped)} | ${unfinished.map(t=>`${t.test} (${t.status})`).join(', ')}`
            + ` |${baseline ? ` ${failedBefore} |` : ''}`);
    }

    lines.push('', '## By test', '');
    lines.push(`| test | windows | status | executed | failures | todo | skipped | seconds |${
        baseline ? ' before -> after |' : ''}`);
    lines.push(`|---|---|---|---|---|---|---|---|${baseline ? '---|' : ''}`);
    for (const test of report.tests)
    {
        lines.push(`| ${key(test)} | ${test.windows ?? '-'} | ${test.status}`
            + ` | ${test.executed ?? '-'} | ${test.failures}`
            + ` | ${test.todo ?? '-'} | ${test.skipped} | ${(test.wallMs / 1000).toFixed(1)} |${
                baseline ? ` ${compared(test, earlier.get(key(test)))} |` : ''}`);
    }

    const crashed = report.tests.filter(t=>t.error || t.died || t.spins);
    if (crashed.length > 0)
    {
        lines.push('', '## Where the engine stopped', '');
        for (const test of crashed)
        {
            lines.push(`### ${key(test)}: ${test.status}`, '');
            lines.push('```');
            if (test.error)
            {
                lines.push(`${test.error.reason}: ${test.error.message}`);
                if (test.error.trace)
                {
                    // Where it stood and what it called last; the register dump
                    // and the stack words below that are in report.json.
                    const trace = test.error.trace.split('\n');
                    lines.push(...trace.slice(0, 4),
                        ...trace.filter(line=>/^(last calls|frame chain| {2}0x)/.test(line))
                            .slice(0, 8));
                }
                if (test.error.stack && test.status === 'engine-crash')
                {
                    lines.push(...test.error.stack.split('\n').slice(1, 8));
                }
            }
            if (test.died)
            {
                lines.push(test.died);
            }
            if (test.spins)
            {
                lines.push(`it does nothing but print this line: ${test.spins.trim()}`);
            }
            if (test.lastSeen)
            {
                lines.push(`last check seen: ${test.lastSeen}`);
            }
            lines.push('```', '');
        }
    }

    /**
     * A test's failed checks, the line that fails most first: one wrong answer
     * checked in a loop is one fix, and it would otherwise fill the listing.
     *
     * @param {FailedCheck[]} checks
     */
    const listChecks = checks=>{
        /** @type {Map<string, { count: number, first: FailedCheck }>} */
        const grouped = new Map();
        for (const check of checks)
        {
            const where = `${check.file}:${check.line}`;
            const held = grouped.get(where);
            if (held)
            {
                held.count++;
            }
            else
            {
                grouped.set(where, { count: 1, first: check });
            }
        }
        const top = [...grouped].sort((a, b)=>b[1].count - a[1].count).slice(0, failures);
        for (const [where, { count, first }] of top)
        {
            const kind = first.kind === 'Test failed' ? '' : `${first.kind}: `;
            lines.push(`- \`${where}\`${count > 1 ? ` (x${count})` : ''}: `
                + `${kind}${cell(first.message).slice(0, 200)}`);
        }
        if (grouped.size > top.length)
        {
            lines.push(`- ... ${grouped.size - top.length} more lines`);
        }
    };

    lines.push('', '## Failed checks', '');
    for (const test of report.tests.filter(t=>t.failed.length > 0 || t.exceptions.length > 0))
    {
        lines.push(`### ${key(test)} (${test.failures} failures)`, '');
        listChecks(test.failed);
        for (const exception of test.exceptions)
        {
            lines.push(`- ${cell(exception)}${test.lastSeen ? ` (after ${test.lastSeen})` : ''}`);
        }
        lines.push('');
    }

    const missing = report.tests.map(t=>({ test: t, names: (t.missing ?? [])
        .filter(name=>!EXPECTED_MISSING.has(name)) })).filter(({ names })=>names.length > 0);
    if (missing.length > 0)
    {
        // A test that asks GetProcAddress for a function and calls what it got
        // calls null when this build has none: the run stops there, far from
        // the name that explains it.
        lines.push('## Asked for by name and not found', '');
        for (const { test, names } of missing)
        {
            lines.push(`- ${key(test)}: ${names.join(', ')}`);
        }
        lines.push('');
    }

    /** @type {Map<string, number>} */
    const unimplemented = new Map();
    for (const test of report.tests)
    {
        for (const name of test.unimplemented)
        {
            unimplemented.set(name, (unimplemented.get(name) ?? 0) + 1);
        }
    }
    if (unimplemented.size > 0)
    {
        lines.push('## Called and not implemented', '');
        lines.push([...unimplemented].sort((a, b)=>b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([name, count])=>`${name}${count > 1 ? ` (${count} tests)` : ''}`).join(', '));
        lines.push('');
    }
    /** @type {Set<string>} */
    const divergences = new Set(report.tests.flatMap(t=>t.divergences));
    if (divergences.size > 0)
    {
        lines.push('## Divergences the engine reported', '');
        for (const divergence of divergences)
        {
            lines.push(`- ${cell(divergence).slice(0, 240)}`);
        }
        lines.push('');
    }
    return `${lines.join('\n')}\n`;
}

async function main(){
    const options = parseArgs(process.argv.slice(2));
    /** @type {[string, string[] | null][]} */
    const wanted = [];
    if (options.preset)
    {
        const preset = PRESETS[options.preset];
        if (!preset)
        {
            console.error(`no preset ${options.preset}: ${Object.keys(PRESETS).join(', ')}`);
            process.exit(2);
        }
        wanted.push(...preset);
    }
    for (const spec of options.specs)
    {
        const [module, test] = spec.split(':');
        wanted.push([module, test ? test.split(',') : null]);
    }
    if (options.fetch || !existsSync(options.winetest))
    {
        if (!options.fetch)
        {
            console.error(`${options.winetest} is not there: run with --fetch to download it`
                + ` from ${options.winetestUrl}`);
            process.exit(2);
        }
        await download(options.winetestUrl, options.winetest);
    }
    if (wanted.length === 0)
    {
        if (options.fetch)
        {
            return;
        }
        console.error('usage: node tools/run/wine-tests.mjs [--fetch] [--preset games]'
            + ' <dll>[:<test>[,<test>]] ...');
        process.exit(2);
    }

    const winetest = new Uint8Array(await readFile(options.winetest));
    const width = await widthOf(winetest);
    checkPackage(options.winetest, width, options.build);
    const baseline = options.baseline ? JSON.parse(await readFile(options.baseline, 'utf8')) : null;
    if (baseline)
    {
        baselineWidth(baseline, width);
        if (!baseline.width)
        {
            console.log('the baseline says no width: taken as i386');
        }
    }
    const build = await buildId(winetest);
    const extracted = new URL(options.build.extracted, LOCAL);
    await mkdir(extracted, { recursive: true });
    const settings = { timeout: options.timeout, corkConfig: options.corkConfig,
        volume: options.volume, windows: options.windows, engine: options.engine,
        adapter: options.adapter, onPage: options.onPage,
        graphicsConfig: options.graphicsConfig };
    /** @type {Map<string, string>} module -> its bundle, for --browser */
    const bundles = new Map();
    console.log(`winetest build ${build ?? 'unknown'}, ${width}, ${options.jobs} at a time,`
        + ` ${options.timeout} s each`
        + (options.browser ? `, in a browser on ${options.adapter}`
            + (options.onPage ? ', on the page\'s thread' : ', in workers') : ''));

    /** @type {{ module: string, test: string, exePath: string, machine: typeof settings }[]} */
    const plan = [];
    /** @type {TestReport[]} */
    const unavailable = [];
    for (const [module, tests] of wanted)
    {
        const exe = await extractTest(winetest, module);
        if (!exe)
        {
            console.error(`${module}: winetest carries no ${module}_test.exe`);
            continue;
        }
        const exePath = fileURLToPath(new URL(`${module}_test.exe`, extracted));
        await writeFile(exePath, exe);
        if (options.browser)
        {
            bundles.set(module, packTest(module, exePath,
                options.build === WINETEST.x64));
        }
        const machine = { ...settings, windows: options.windows
            ?? windowsOf(module, importsOf(exe)) };
        let names = tests;
        if (!names)
        {
            // The program is the only record of which tests it holds.
            const listed = await runInChild(exePath, '--list', machine);
            names = parseOutput(listed.output).names;
            if (names.length === 0)
            {
                unavailable.push(summarise(module, '--list', listed));
                console.log(`${module}: --list printed no tests`
                    + ` (${listed.error?.message ?? listed.died ?? 'no output'})`);
                continue;
            }
        }
        for (const test of names)
        {
            plan.push({ module, test, exePath, machine });
        }
    }

    if (options.raw)
    {
        await mkdir(options.raw, { recursive: true });
    }
    const started = new Date();
    const results = await pool(plan.map(({ module, test, exePath, machine })=>async()=>{
        const result = options.browser
            ? await runInBrowser(/** @type {string} */ (bundles.get(module)), module, test,
                machine)
            : await runInChild(exePath, test, machine);
        if (options.raw)
        {
            await writeFile(join(options.raw, `${module}-${test}.txt`), result.output);
        }
        const report = { ...summarise(module, test, result,
            options.browser ? null : MAIN_PROCESS), windows: machine.windows };
        console.log(`  ${`${module}:${test}`.padEnd(28)} ${report.status.padEnd(15)}`
            + ` executed ${String(report.executed ?? '-').padStart(6)}`
            + ` failures ${String(report.failures).padStart(5)}`
            + ` ${(report.wallMs / 1000).toFixed(1).padStart(6)} s`
            + (report.error
                ? `  ${report.error.reason}: ${report.error.message.slice(0, 100)}` : '')
            + (report.spins ? `  spins on the line "${report.spins.trim().slice(0, 120)}"` : '')
            + (report.died ? `  ${report.died.split('\n')[0]}` : ''));
        return report;
    }), options.jobs);

    const report = {
        build,
        width,
        started: started.toISOString(),
        tests: [...unavailable, ...results],
    };
    const stamp = started.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
    const out = options.out
        ? pathToFileURL(`${options.out.replace(/\/$/, '')}/`)
        : new URL(`reports/${stamp}/`, LOCAL);
    await mkdir(out, { recursive: true });
    await writeFile(new URL('report.json', out), `${JSON.stringify(report, null, 1)}\n`);
    await writeFile(new URL('report.md', out),
        markdown(report, { failures: options.failures, baseline }));
    console.log(`\nreport: ${fileURLToPath(new URL('report.md', out))}`);
    if (options.engine && !translatedOn(report.tests))
    {
        console.error(`--engine ${options.engine}: NOT MEASURED, no test ran translated code`);
        process.exitCode = 1;
    }
    if (options.translateFirst)
    {
        const not = notTranslated(report.tests);
        console.log(not.length > 0 ? `--translate-first: NOT MEASURED in ${not.length} of ${
            report.tests.length}\n${not.join('\n')}` : '--translate-first: each test that ended'
            + ` ran ${100 * TRANSLATED_LEAST} % translated or more`);
        process.exitCode = not.length === 0 ? process.exitCode : 1;
    }
    if (options.gate)
    {
        if (!baseline)
        {
            throw new Error('wine-tests: --gate compares with a --baseline report');
        }
        const worse = regressions(report, baseline);
        console.log(worse.length === 0 ? 'gate: nothing got worse than the baseline'
            : `gate: ${worse.length} worse than the baseline\n${worse.join('\n')}`);
        process.exitCode = worse.length === 0 ? process.exitCode : 1;
    }
}

if (isMain(import.meta.url))
{
    checkNode(process.versions.node,
        JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')).engines.node);
    if (process.argv[2] === '--child')
    {
        const [, , , exePath, test, settings] = process.argv;
        await runChild(exePath, test === '--' ? '' : test, parseSettings(settings));
    }
    else
    {
        await main();
    }
}
