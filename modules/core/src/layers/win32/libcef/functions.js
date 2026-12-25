/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * libcef -- the Chromium Embedded Framework's C API, answered by this engine
 * rather than by the framework a program ships beside itself.
 *
 * A program that embeds Chromium brings the whole browser as libcef.dll: a
 * rendering engine, a JavaScript engine, a network stack, a font system and a
 * GPU process. This engine already runs inside such a browser, so running a
 * second one as translated x86 under it buys nothing and costs everything --
 * the page it would show is shown by the host instead. What is answered here
 * is the framework's contract with the program: its start (the API hash, the
 * process role, initialisation and the browser process handler's callbacks),
 * its message loop and the tasks posted to it, and the reference-counted
 * objects it hands across.
 *
 * Written against CEF 126's C headers (`include/capi`, branch 6478): every
 * export is cdecl (CEF_EXPORT), every callback through a structure stdcall
 * (CEF_CALLBACK) with the structure itself as its first argument. An export
 * not yet answered says so once and answers zero.
 */

import { CEF_BASE, createCefObjects } from './objects.js';
import { createCefStrings } from './strings.js';
import { commandLineMethods, emptyCommandLine, parseCommandLine, splitCommandLine }
    from './command-line.js';
import { struct } from '../../../system/layout.js';
import { utf8 } from '../../../system/text.js';
import { partsOf } from '../../../system/signature.js';

/** cef_app_t, cef_browser_process_handler_t and cef_task_t, as far as they are called. */
const CEF_APP = struct([['base', CEF_BASE], ['on_before_command_line_processing', 'ptr'],
    ['on_register_custom_schemes', 'ptr'], ['get_resource_bundle_handler', 'ptr'],
    ['get_browser_process_handler', 'ptr']]);
const CEF_BROWSER_PROCESS_HANDLER = struct([['base', CEF_BASE],
    ['on_register_custom_preferences', 'ptr'], ['on_context_initialized', 'ptr']]);
const CEF_TASK = struct([['base', CEF_BASE], ['execute', 'ptr']]);

/** cef_thread_id_t: the browser process's UI thread, the one every task runs on here. */
const TID_UI = 0;

/**
 * cef_api_hash(entry): the platform hash this framework's headers were built
 * with (0), the universal one (1) and the commit (2). A program compares the
 * first with its own and refuses to start on a mismatch; these are CEF 126's
 * for Windows, as its libcef.dll answers them.
 */
const API_HASHES = ['8e4d334971e43b4e56c93030410b02d735d99c8b',
    '13586d84cb6038b38bf769db815e59d3d152d474', '2e81dea53f5ecdc1c057e4c70ecd66151987296a'];

/** Every export of CEF 126's libcef.dll a program may import, and an older one's. */
const EXPORTS = Object.freeze([
    'cef_api_hash', 'cef_execute_process', 'cef_initialize', 'cef_shutdown',
    'cef_do_message_loop_work', 'cef_run_message_loop', 'cef_quit_message_loop',
    'cef_currently_on', 'cef_post_task', 'cef_post_delayed_task',
    'cef_set_force_device_scale_factor', 'cef_get_device_scale_factor_for_screen_rect',
    'cef_is_hardware_acceleration_enabled', 'cef_is_gpu_compositing_disabled',
    'cef_generate_gpu_report', 'cef_set_reduced_motion_enabled', 'cef_set_preferred_contrast',
    'cef_set_minimum_font_size', 'cef_command_line_create', 'cef_command_line_get_global',
    'cef_log', 'cef_string_list_alloc', 'cef_string_list_free', 'cef_string_list_size',
    'cef_string_list_value', 'cef_string_list_append', 'cef_string_map_alloc',
    'cef_string_map_free', 'cef_string_map_size', 'cef_string_map_key', 'cef_string_map_value',
    'cef_string_map_append', 'cef_string_multimap_alloc', 'cef_string_multimap_free',
    'cef_string_multimap_size', 'cef_string_multimap_key', 'cef_string_multimap_value',
    'cef_string_multimap_append', 'cef_string_userfree_utf8_free', 'cef_string_utf8_set',
    'cef_string_utf8_clear', 'cef_string_utf8_cmp', 'cef_string_wide_to_utf8',
    'cef_string_utf16_clear', 'cef_string_utf8_to_utf16', 'cef_string_userfree_utf16_free',
    // An older framework's, which a program built against it imports (Half-Life's
    // chromehtml.dll): its wide strings and list copy answered, the rest zero -- no
    // browser, no cookie -- with a divergence, as any export not answered yet.
    'cef_string_wide_clear', 'cef_string_utf8_to_wide', 'cef_string_list_copy',
    'cef_browser_create_sync', 'cef_set_cookie', 'cef_visit_url_cookies',
]);

/** Those not answered yet, as CEF's C headers declare them. */
const DECLARED = Object.freeze([
    'int cef_crash_reporting_enabled(void)',
    'void cef_set_crash_key_value(const cef_string_t* key, const cef_string_t* value)',
    'cef_v8value_t* cef_v8value_create_undefined(void)',
    'cef_v8value_t* cef_v8value_create_null(void)',
    'cef_v8value_t* cef_v8value_create_bool(int value)',
    'cef_v8value_t* cef_v8value_create_int(int32_t value)',
    'cef_v8value_t* cef_v8value_create_uint(uint32_t value)',
    'cef_v8value_t* cef_v8value_create_double(double value)',
    'cef_v8value_t* cef_v8value_create_string(const cef_string_t* value)',
    'cef_v8value_t* cef_v8value_create_object(cef_v8accessor_t* accessor, '
        + 'cef_v8interceptor_t* interceptor)',
    'cef_v8value_t* cef_v8value_create_array(int length)',
    'cef_v8value_t* cef_v8value_create_array_buffer(void* buffer, size_t length, '
        + 'cef_v8array_buffer_release_callback_t* release_callback)',
    'cef_v8value_t* cef_v8value_create_function(const cef_string_t* name, '
        + 'cef_v8handler_t* handler)',
    'cef_v8value_t* cef_v8value_create_promise(void)',
    'cef_v8context_t* cef_v8context_get_current_context(void)',
    'cef_dictionary_value_t* cef_dictionary_value_create(void)',
    'cef_list_value_t* cef_list_value_create(void)',
    'cef_binary_value_t* cef_binary_value_create(const void* data, size_t data_size)',
    'cef_value_t* cef_value_create(void)',
    'cef_stream_reader_t* cef_stream_reader_create_for_file(const cef_string_t* fileName)',
    'cef_stream_reader_t* cef_stream_reader_create_for_data(void* data, size_t size)',
    'cef_request_t* cef_request_create(void)',
    'cef_urlrequest_t* cef_urlrequest_create(cef_request_t* request, '
        + 'cef_urlrequest_client_t* client, cef_request_context_t* request_context)',
    'cef_post_data_t* cef_post_data_create(void)',
    'cef_post_data_element_t* cef_post_data_element_create(void)',
    'int cef_parse_url(const cef_string_t* url, cef_urlparts_t* parts)',
    'cef_cookie_manager_t* cef_cookie_manager_get_global_manager('
        + 'cef_completion_callback_t* callback)',
    'cef_preference_manager_t* cef_preference_manager_get_global(void)',
    'cef_request_context_t* cef_request_context_get_global_context(void)',
    'int cef_browser_host_create_browser(const cef_window_info_t* windowInfo, '
        + 'cef_client_t* client, const cef_string_t* url, const cef_browser_settings_t* settings, '
        + 'cef_dictionary_value_t* extra_info, cef_request_context_t* request_context)',
    'cef_process_message_t* cef_process_message_create(const cef_string_t* name)',
    'int cef_build_revision(void)',
]);

/**
 * @typedef {Object} CefHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(name: string, fn: any) => number} register  A handler placed in guest code.
 * @property {(entry: number, args: number[], thread?: any) => Promise<number>} callGuest
 * @property {() => any} currentThread
 * @property {() => string} commandLine  The process's, as GetCommandLineW answers it.
 * @property {(text: string) => void} [log]  Where the framework's own log lines go.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @param {CefHost} host
 */
export function createLibcefFunctions(host){
    const { guest } = host;
    const APP = CEF_APP.at(guest.pointerSize);
    const HANDLER = CEF_BROWSER_PROCESS_HANDLER.at(guest.pointerSize);
    const TASK = CEF_TASK.at(guest.pointerSize);

    const objects = createCefObjects(host);
    // ponytail: UTF-8 strings, as the one framework build measured (CEF 126 as
    // Steam ships it) has them; a stock UTF-16 build needs this read from
    // which cef_string_*_set the program imports.
    const strings = createCefStrings(host, { utf8: true });

    /** @type {number} the process's command line, one object for every caller */
    let globalLine = 0;
    /** @param {import('./command-line.js').CommandLine} line */
    const newLine = line=>objects.make('cef_command_line', { line });
    objects.define('cef_command_line', commandLineMethods({
        read: strings.read,
        userfree: strings.userfree,
        fillList: strings.fillList,
        fillMap: strings.fillMap,
        copy: newLine,
        // argv as main received it: char* each, the system's code page.
        argv: (count, at)=>Array.from({ length: count },
            (_, i)=>strings.utf8At(guest.ptr(at + i * guest.pointerSize), -1)),
    }));

    /** The hash strings, written once where the program may keep pointing at them. */
    const hashes = new Map();
    /** @param {number} entry */
    const hashAt = entry=>{
        if (!hashes.has(entry))
        {
            const text = API_HASHES[entry] ?? '';
            const at = host.allocate(text.length + 1);
            guest.setBytes(at, utf8.encode(`${text}\0`));
            hashes.set(entry, at);
        }
        return hashes.get(entry);
    };

    /**
     * The UI thread's queue: the tasks posted to it, in order, each a
     * cef_task_t whose execute runs on the thread in the message loop.
     *
     * @type {number[]}
     */
    const queue = [];
    /** @type {(() => void) | null} */
    let wake = null;
    /** Set by cef_quit_message_loop; a loop ends when it sees it. */
    const loop = { quit: false };
    /** @type {any} The thread that called cef_initialize: CEF's UI thread. */
    let uiThread = null;
    /** @type {number} The cef_app_t the program initialised with. */
    let app = 0;

    /** @param {number} task */
    const post = task=>{
        queue.push(task);
        wake?.();
        wake = null;
    };

    /**
     * The framework's start, as the UI thread's first task would run it: the
     * browser process handler told the context is ready.
     *
     * @param {any} thread
     */
    const contextInitialized = async thread=>{
        const getHandler = app === 0 ? 0 : guest.ptr(app + APP.get_browser_process_handler);
        // callGuest answers EAX alone: a handler past 4 GiB needs RAX whole (card W).
        const handler = getHandler === 0 ? 0
            : await host.callGuest(getHandler, [app], thread) >>> 0;
        const ready = handler === 0 ? 0 : guest.ptr(handler + HANDLER.on_context_initialized);
        host.log?.(`context initialized: browser process handler 0x${handler.toString(16)},`
            + ` on_context_initialized 0x${ready.toString(16)}`);
        if (ready !== 0)
        {
            await host.callGuest(ready, [handler], thread);
        }
    };

    /** Runs what is queued, in order, on the thread pumping. @param {any} thread */
    const drain = async thread=>{
        while (queue.length > 0 && !loop.quit)
        {
            const task = /** @type {number} */ (queue.shift());
            const execute = guest.ptr(task + TASK.execute);
            if (execute !== 0)
            {
                await host.callGuest(execute, [task], thread);
            }
        }
    };

    /** @type {Set<string>} */
    const said = new Set();
    /** @param {string} name @param {{ sig: string } | { argBytes: number }} [call] */
    const notYet = (name, call = { argBytes: 0 })=>({
        convention: 'cdecl',
        ...call,
        handler: ()=>{
            if (!said.has(name))
            {
                said.add(name);
                host.divergence?.(name, 'not answered yet: zero');
            }
            return 0;
        },
    });

    /** @type {Record<string, { convention: 'cdecl', argBytes?: number,
        * sig?: string, handler: Function,
        returns?: string }>} */
    const answered = {
        cef_api_hash: { sig: 'const char* cef_api_hash(int entry)',
            convention: 'cdecl', handler: (/** @type {number[]} */ [entry])=>hashAt(entry | 0) },

        /**
         * -1: this is the browser process. Here every process is: a
         * subprocess this framework would start (a renderer, a GPU process)
         * is the host's own.
         */
        cef_execute_process: {
            sig: 'int cef_execute_process(const cef_main_args_t*, cef_app_t*, '
                + 'void* sandbox)',
            convention: 'cdecl', handler: ()=>-1,
        },

        /**
         * The context is ready at once; the browser process handler hears so
         * as the UI thread's first task, as CEF tells it.
         */
        cef_initialize: { sig: 'int cef_initialize(const cef_main_args_t*, '
                              + 'const cef_settings_t*, cef_app_t* application, void* sandbox)',
        convention: 'cdecl', handler: (/** @type {number[]} */ [, , application])=>{
            app = application;
            uiThread = host.currentThread();
            loop.quit = false;
            return 1;
        } },

        cef_command_line_create: { sig: 'cef_command_line_t* cef_command_line_create(void)',
            convention: 'cdecl', handler: ()=>newLine(emptyCommandLine()) },

        /** The process's own. */
        cef_command_line_get_global: { sig: 'cef_command_line_t* cef_command_line_get_global(void)',
            convention: 'cdecl', handler: ()=>{
                if (globalLine === 0)
                {
                    globalLine = newLine(parseCommandLine(splitCommandLine(host.commandLine())));
                }
                return globalLine;
            } },

        cef_log: { sig: 'void cef_log(const char* file, int line, int severity, '
                       + 'const char* message)',
        convention: 'cdecl', handler: (/** @type {number[]} */ [file, line, severity, message])=>{
            const text = (/** @type {number} */ at)=>strings.utf8At(at, -1);
            host.log?.(`[${severity | 0}] ${text(file)}(${line | 0}): ${text(message)}`);
            return 0;
        } },

        ...strings.exports,

        cef_shutdown: { sig: 'void cef_shutdown(void)', convention: 'cdecl', handler: ()=>0 },

        /** The UI thread runs what is posted to it until cef_quit_message_loop. */
        cef_run_message_loop: { sig: 'void cef_run_message_loop(void)',
            convention: 'cdecl', handler: async()=>{
                const thread = host.currentThread();
                await contextInitialized(thread);
                while (!loop.quit)
                {
                    await drain(thread);
                    if (!loop.quit && queue.length === 0)
                    {
                        await new Promise(resolve=>{
                            wake = /** @type {() => void} */ (resolve);
                        });
                    }
                }
                return 0;
            } },

        /** What is queued now, run once. */
        cef_do_message_loop_work: { sig: 'void cef_do_message_loop_work(void)',
            convention: 'cdecl', handler: async()=>{
                await drain(host.currentThread());
                return 0;
            } },

        cef_quit_message_loop: { sig: 'void cef_quit_message_loop(void)',
            convention: 'cdecl', handler: ()=>{
                loop.quit = true;
                wake?.();
                wake = null;
                return 0;
            } },

        /** Only the UI thread is one of CEF's. */
        cef_currently_on: { sig: 'int cef_currently_on(cef_thread_id_t)',
            convention: 'cdecl', handler: (/** @type {number[]} */ [id])=>((id | 0) === TID_UI
                && host.currentThread() === uiThread ? 1 : 0) },

        /** Every thread's work on the UI thread. */
        cef_post_task: { sig: 'int cef_post_task(cef_thread_id_t, cef_task_t*)',
            convention: 'cdecl', handler: (/** @type {number[]} */ [, task])=>{
                post(task);
                return 1;
            } },

        cef_post_delayed_task: { sig: 'int cef_post_delayed_task(cef_thread_id_t, cef_task_t*, '
            + 'int64 delay_ms)',
        convention: 'cdecl', handler: (/** @type {number[]} */ [, task, delay])=>{
            setTimeout(()=>post(task), Math.max(0, delay | 0));
            return 1;
        } },
    };

    return Object.fromEntries([
        ...EXPORTS.map(name=>[name, answered[name] ?? notYet(name)]),
        ...DECLARED.map(sig=>[partsOf(sig).name, notYet(partsOf(sig).name, { sig })]),
    ]);
}
