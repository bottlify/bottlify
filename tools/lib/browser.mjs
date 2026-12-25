/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync }
    from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpEndpoint } from './cdp.mjs';

/**
 * Finds and launches a Chromium-based browser with a CDP endpoint.
 */

/** The name a launch's own profile starts with, in the temporary directory. */
const PROFILE_PREFIX = 'bottlify-browser-';

/**
 * Ends a browser an earlier run left on this profile. A run whose node process
 * was killed outright (the host reclaiming memory) cannot close its browser,
 * and the orphan kept the profile's lock and seven gigabytes -- enough for the
 * next run to be killed the same way. Best effort: nothing to end is fine.
 *
 * @param {string} profileRoot
 */
function closeLeftBehind(profileRoot){
    try
    {
        if (process.platform === 'win32')
        {
            const needle = profileRoot.replace(/'/g, "''");
            execFileSync('powershell', ['-NoProfile', '-Command',
                `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'"`
                + ` | Where-Object { $_.CommandLine -like '*${needle}*' }`
                + ' | ForEach-Object { Stop-Process -Id $_.ProcessId -Force'
                + ' -ErrorAction SilentlyContinue }'], { stdio: 'ignore', timeout: 30_000 });
        }
        else
        {
            execFileSync('pkill', ['-f', `--user-data-dir=${profileRoot}`], { stdio: 'ignore' });
        }
    }
    catch {
        // Nothing left behind, or no way to ask: the launch goes on.
    }
}

/** The command lines of the browsers running now, '' when they cannot be asked. */
function browserCommandLines(){
    try
    {
        return process.platform === 'win32'
            ? execFileSync('powershell', ['-NoProfile', '-Command',
                `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'"`
                + ' | ForEach-Object { $_.CommandLine }'], { encoding: 'utf8', timeout: 30_000 })
            : execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
    }
    catch {
        return null;
    }
}

/**
 * Removes the profiles earlier runs made and did not remove: a run killed, or
 * timed out, never reaches `shutdown`, and each profile left is up to a GiB.
 * One a running browser names, or touched in the last minute (a run about to
 * start its browser), is another run's and stays.
 */
export function sweepLeftProfiles(){
    const running = browserCommandLines();
    if (running === null)
    {
        return;
    }
    const recent = Date.now() - 60_000;
    for (const name of readdirSync(tmpdir()))
    {
        const root = join(tmpdir(), name);
        if (!name.startsWith(PROFILE_PREFIX) || running.includes(root))
        {
            continue;
        }
        try
        {
            if (statSync(root).mtimeMs < recent)
            {
                rmSync(root, { recursive: true, force: true });
            }
        }
        catch {
            // Gone meanwhile, or still held: the next launch tries again.
        }
    }
}

/**
 * The browser's memory, all its processes together, in megabytes: 8192 unless
 * CDP_TEST_MEMORY_MB says otherwise, 0 for no ceiling. One ceiling for all of
 * them, because a tab's memory is split between its renderer (the page and its
 * workers) and the GPU process (its textures and buffers). A title that ran away
 * with memory paged the whole VM until it stopped answering; with a ceiling it
 * is the browser that dies of it, and the run reports that.
 */
function memoryLimitMb(){
    const said = process.env.CDP_TEST_MEMORY_MB;
    return said !== undefined && said !== '' ? Number(said) : 8192;
}

/**
 * Puts the browser and the processes it has started into one job object with
 * that ceiling (Windows only; elsewhere the ceiling is not set, and says so).
 *
 * @param {import("node:child_process").ChildProcess} proc
 */
function limitMemory(proc){
    const limit = memoryLimitMb();
    if (!limit)
    {
        return;
    }
    if (process.platform !== 'win32')
    {
        console.error(`browser memory ceiling of ${limit} MB not set: only Windows has one here`);
        return;
    }
    const script = fileURLToPath(new URL('./job-limit.ps1', import.meta.url));
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
        '-ProcessId', String(proc.pid), '-LimitMb', String(limit)],
    { stdio: 'ignore', timeout: 60_000 });
    console.error(`browser memory ceiling: ${limit} MB`);
}

/** The browser's backgrounding of a hidden page, off: a page measured runs as one in front. */
export const BACKGROUND_OFF = Object.freeze(['--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling']);

/**
 * V8's switches every browser here is started with. Chrome for Testing runs with Google's field
 * trials on, and one, turbolev, makes a number in the heap at each `performance.now()`: 115 bytes
 * a step of a still scene's engine, where V8 as it ships has 20.
 */
const V8_DEFAULTS = '--no-turbolev';

/**
 * A launch's flags with those of V8 in one `--js-flags`, as a browser hears only the last: the
 * defaults first, so that a caller may say otherwise (`--turbolev`).
 * @param {string[]} flags
 */
export function withV8Defaults(flags){
    const own = flags.filter(flag=>flag.startsWith('--js-flags='))
        .map(flag=>flag.slice('--js-flags='.length));
    return [...flags.filter(flag=>!flag.startsWith('--js-flags=')),
        `--js-flags=${[V8_DEFAULTS, ...own].join(' ')}`];
}

const INSTALLED = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    // A cloud machine's: the whole browser, its headless shell beside it.
    '/opt/pw-browsers/chromium',
];

/** Playwright's own whole Chromium, where it is all a machine has. */
function playwrightBrowser(){
    try
    {
        return createRequire(import.meta.url)('playwright').chromium.executablePath();
    }
    catch {
        return '';
    }
}

/** Whether a path, or what it links to, is Chromium's headless shell. @param {string} path */
const isShell = path=>/headless[-_]shell/i.test(basename(realpathSync(path)))
    || /headless[-_]shell/i.test(basename(path));

/**
 * The browser a tool runs: the one named, else the first installed - never Chromium's headless
 * shell where a whole browser is. Its renderer dies (signal 11) at a wasm access out of
 * bounds, which the whole browser throws as an error and a translation worker makes on purpose
 * (`compiled-ahead.js`): 159.0.8154.112, the first of 200 such.
 *
 * @param {{ named?: (string | undefined)[], installed?: string[], own?: () => string }} [where]
 * @returns {string} path to a usable browser executable
 */
export function findBrowser(where = {}){
    const { named = [process.env.CDP_TEST_CHROME, process.env.CHROME_BIN], installed = INSTALLED,
        own = playwrightBrowser } = where;
    const there = (/** @type {string | undefined} */ path)=>!!path && existsSync(path);
    const asked = named.find(there);
    if (asked && !isShell(asked))
    {
        return asked;
    }
    const whole = [...installed, own()].find(path=>there(path) && !isShell(path));
    if (asked)
    {
        console.error(`browser: ${asked} is a headless shell, which dies of a wasm trap; ${
            whole ? `${whole} instead` : 'no whole browser is here to take instead'}`);
    }
    const found = whole ?? asked;
    if (!found)
    {
        throw new Error('No Chromium-based browser found. Set CDP_TEST_CHROME to the executable'
            + ' path.');
    }
    return found;
}

/**
 * @typedef {Object} BrowserHandle
 * @property {import("node:child_process").ChildProcess} proc
 * @property {string} browserWs    Browser-level CDP WebSocket URL.
 * @property {string} browser      What it says it is, and its path: part of every answer.
 * @property {string} profileRoot  The user-data dir in use.
 * @property {boolean} ownProfile  Whether it is a temporary dir this call made
 *     (removed on shutdown) rather than one the caller named (kept).
 */

/**
 * Launches a headless browser exposing a CDP endpoint.
 *
 * @param {Object} [options]
 * @param {string} [options.browser] Path to the browser executable.
 * @returns {Promise<BrowserHandle>}
 */
export function launch({ browser = findBrowser() } = {}){
    return start(browser, [
        '--disable-gpu',
        '--autoplay-policy=no-user-gesture-required',
    ]);
}

/**
 * Launches a headless browser that will hand out a GPU.
 *
 * The acceptance probe launches with `--disable-gpu`, which is right for it and
 * fatal for anything that draws, so a scenario needing a device asks for one
 * here. Two of these flags were each the difference between a device and none,
 * and both were found by measurement: `--enable-unsafe-webgpu` stops the
 * browser refusing every adapter it has not blessed -- without it
 * `requestAdapter` answers null and Dawn reports "no available adapters", which
 * reads as a machine with no WebGPU at all -- and `--enable-unsafe-swiftshader`
 * leaves a software adapter available where there is no hardware one. Which
 * adapter answered is worth reporting, because a software rasteriser and a real
 * one are not the same measurement.
 *
 * @param {Object} [options]
 * @param {string} [options.browser]
 * @param {boolean} [options.headed]  A window a person can watch, for a run they asked to see.
 * @param {string} [options.profileDir]  A user-data dir of the caller's own,
 *     kept rather than removed on shutdown -- what a warm-store measurement
 *     needs, since OPFS is scoped to the profile and a fresh one starts cold
 *     every time.
 * @param {string[]} [options.extraFlags]  Extra Chrome flags a scenario needs on
 *     top of the common GPU set, e.g. `--js-flags=--no-liftoff` for a V8-tiering
 *     diagnostic run.
 * @param {boolean} [options.hardware]  Refuse a software adapter, or none: the run is then not
 *     measured rather than passed on it. `--adapter hardware` of any tool's command line.
 * @returns {Promise<BrowserHandle & { adapter: GpuAdapter | null }>}  with the adapter its
 *     pages are given, said on stderr too: what was drawn on is part of every answer
 */
export async function launchWithGpu(
    { browser = findBrowser(), headed = false, profileDir, extraFlags = [],
        hardware = asksHardware(process.argv) } = {},
)
{
    const handle = await start(browser, [
        '--enable-unsafe-webgpu',
        '--enable-unsafe-swiftshader',
        // A scenario clicks Play through the protocol, and the browser does not
        // count that as a gesture: the audio context stays suspended, the
        // launcher switches sound off, and a run that was meant to measure
        // sound measures its absence. Nobody sits at this browser to click.
        '--autoplay-policy=no-user-gesture-required',
        ...extraFlags,
    ], headed, profileDir);
    try
    {
        const adapter = await adapterOf(handle.browserWs);
        console.error(describeAdapter(adapter));
        if (hardware && (adapter === null || isSoftware(adapter)))
        {
            throw new Error(`not measured: a card was asked for, ${describeAdapter(adapter)}`);
        }
        return Object.assign(handle, { adapter });
    }
    catch (e){
        await shutdown(handle);
        throw e;
    }
}

/** @typedef {{ vendor: string, architecture: string, description: string }} GpuAdapter */

/** How long a browser has to give an adapter, and between two asks. */
const ADAPTER_MS = 10_000;
const ASK_MS = 25;

/**
 * The first adapter an ask of `ask` answers, or null where none came in the time. A headless
 * browser on a real card answers null for about its first half second, then the card.
 *
 * @param {() => Promise<GpuAdapter | null>} ask @param {number} [within]
 * @returns {Promise<GpuAdapter | null>}
 */
export async function firstAdapter(ask, within = ADAPTER_MS){
    for (const until = performance.now() + within; ;)
    {
        const adapter = await ask();
        if (adapter !== null || performance.now() >= until)
        {
            return adapter;
        }
        await new Promise(done=>setTimeout(done, ASK_MS));
    }
}

/**
 * The adapter a page of the browser is given, waited for in a page of its own.
 *
 * @param {string} browserWs
 */
async function adapterOf(browserWs){
    const cdp = new CdpEndpoint(browserWs);
    await cdp.open();
    try
    {
        // A file is a secure context, which `about:blank` is not: there is no navigator.gpu.
        const { targetId } = await cdp.send('Target.createTarget',
            { url: new URL('blank.html', import.meta.url).href });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        const found = await firstAdapter(async()=>(await cdp.send('Runtime.evaluate', {
            expression: `navigator.gpu?.requestAdapter().then(one => one && {
                vendor: one.info.vendor, architecture: one.info.architecture,
                description: one.info.description }) ?? null`,
            awaitPromise: true, returnByValue: true }, sessionId)
            // The page going from blank to the file takes an ask in flight with it.
            .catch(()=>null))?.result?.value ?? null);
        await cdp.send('Target.closeTarget', { targetId });
        return found;
    }
    finally
    {
        cdp.close();
    }
}

/**
 * Whether a command line asks for a card. A word it does not know is refused: a run would else
 * pass on whatever answered.
 *
 * @param {string[]} argv
 */
export function asksHardware(argv){
    const at = argv.indexOf('--adapter');
    if (at >= 0 && argv[at + 1] !== 'hardware')
    {
        throw new Error(`--adapter ${argv[at + 1] ?? ''}: only hardware can be asked for`);
    }
    return at >= 0;
}

/** @param {GpuAdapter} adapter */
const isSoftware = adapter=>/swiftshader|llvmpipe|warp/i.test(Object.values(adapter).join(' '));

/** @param {GpuAdapter | null} adapter @returns {string} */
export function describeAdapter(adapter){
    if (adapter === null)
    {
        return `gpu adapter: none in ${ADAPTER_MS / 1000} s`;
    }
    return `gpu adapter: ${Object.values(adapter).filter(Boolean).join(' ') || 'not named'}`
        + `${isSoftware(adapter) ? ' (software, no card)' : ''}`;
}

/** What the browser calls itself, with its version. @param {string} browserWs */
async function productOf(browserWs){
    const cdp = new CdpEndpoint(browserWs);
    await cdp.open();
    try
    {
        return /** @type {string} */ ((await cdp.send('Browser.getVersion')).product);
    }
    finally
    {
        cdp.close();
    }
}

/**
 * Spawns the browser and waits for it to say where its CDP endpoint is.
 *
 * @param {string} browser
 * @param {string[]} flags   What this scenario needs on top of the common set.
 * @param {boolean} [headed]
 * @param {string} [profileDir]
 * @returns {Promise<BrowserHandle>}
 */
function start(browser, flags, headed = false, profileDir){
    const ownProfile = !profileDir;
    // Chrome on Windows does not reliably start a relative `--user-data-dir`
    // -- observed as a launch that never writes a byte to stderr and never
    // exits, rather than a clean error. Absolute is what both branches were
    // already handing it: `mkdtempSync` always answers one.
    const profileRoot = ownProfile
        ? (sweepLeftProfiles(), mkdtempSync(join(tmpdir(), PROFILE_PREFIX)))
        : resolvePath(profileDir);
    if (!ownProfile)
    {
        closeLeftBehind(profileRoot);
        // A browser the harness stopped left its tabs in the profile's session,
        // and the next launch restores them: each a page of the game running
        // beside the one measured, its workers, memory and cores included
        // (five of them, 137 MB each, in one Doom 3 run's renderer count).
        rmSync(join(profileRoot, 'Default', 'Sessions'), { recursive: true, force: true });
    }
    const asked = withV8Defaults(flags);
    console.error(`browser flags of V8: ${asked.at(-1)?.slice('--js-flags='.length)}`);
    const proc = spawn(
        browser,
        [
            ...(headed ? [] : ['--headless=new']),
            // Silent: a measurement's program plays its music through the
            // machine's speakers otherwise, over whatever the person at it is
            // doing; the audio path is still exercised, only not heard.
            '--mute-audio',
            // A fresh profile every launch, so without these a visible window
            // opens on the first-run questions -- a search engine to pick, an
            // account to sign into -- over the page a person came to watch.
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-search-engine-choice-screen',
            '--disable-sync',
            '--disable-features=SigninPromo,SignInProfileCreation,PrivacySandboxSettings4',
            '--no-sandbox',
            '--no-proxy-server',
            '--proxy-bypass-list=*',
            '--window-size=1280,720',
            // A window nobody sees -- covered, or on a screen that is off -- is
            // a background tab to the browser, whose renderer Windows then runs
            // at idle priority: the engine waited for a core a quarter of the
            // time, and the frame times measured were the scheduler's.
            ...BACKGROUND_OFF,
            // The browser's own log, its renderer's and GPU process's among
            // it, into a file: what a crash of the page leaves nowhere else.
            ...process.env.CDP_TEST_CHROME_LOG ? ['--enable-logging=stderr', '--v=0'] : [],
            ...asked,
            `--user-data-dir=${profileRoot}`,
            '--remote-debugging-port=0',
            'about:blank',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
    );

    let stderr = '';
    let browserWs = '';
    const chromeLog = process.env.CDP_TEST_CHROME_LOG ?? '';
    proc.stderr.on('data', chunk=>{
        if (chromeLog)
        {
            appendFileSync(chromeLog, chunk);
        }
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match)
        {
            browserWs = match[1];
        }
    });

    const waitForEndpoint = ()=>
        new Promise((resolve, reject)=>{
            const started = Date.now();
            const timer = setInterval(()=>{
                if (browserWs)
                {
                    clearInterval(timer);
                    resolve(browserWs);
                    return;
                }
                if (proc.exitCode != null)
                {
                    clearInterval(timer);
                    reject(new Error(
                        `browser exited early (${proc.exitCode}): ${stderr.slice(0, 400)}`));
                    return;
                }
                if (Date.now() - started > 15000)
                {
                    clearInterval(timer);
                    reject(new Error(
                        `timed out waiting for the CDP endpoint: ${stderr.slice(0, 400)}`));
                }
            }, 50);
        });

    limitMemory(proc);

    /** @type {BrowserHandle} */
    const handle = { proc, browserWs: '', browser: '', profileRoot, ownProfile };
    return waitForEndpoint().then(async ws=>{
        handle.browserWs = ws;
        handle.browser = `${await productOf(ws)} (${browser})`;
        console.error(`browser: ${handle.browser}`);
        return handle;
    }).catch(async e=>{
        // Started, and not to be spoken to: nobody else has it to end.
        await shutdown(handle);
        throw e;
    });
}

/**
 * Stops the browser and removes its profile, unless the caller named it --
 * a profile passed in for a warm-store run is the caller's to keep.
 * @param {BrowserHandle} handle
 * @returns {Promise<void>}
 */
export async function shutdown(handle){
    if (handle.proc.exitCode === null && handle.proc.signalCode === null)
    {
        const gone = new Promise(resolve=>handle.proc.once('exit', resolve));
        handle.proc.kill();
        await gone;
    }

    if (!handle.ownProfile)
    {
        return;
    }

    // The parent exiting is not the browser being gone: its renderer and zygote
    // children outlive it and go on writing the profile, so a recursive remove
    // can lose the race however long it retries.
    //
    // Which is why this cannot throw. What the harness answers is whether the
    // worker came up and replied; a temporary directory that outlives the run
    // is not part of that answer, and letting its removal fail turned three
    // successful probes into a red build.
    try
    {
        rmSync(handle.profileRoot,
            { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    catch (e){
        console.error(`left ${handle.profileRoot} behind: ${/** @type {Error} */ (e).message}`);
    }
}
