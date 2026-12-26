/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { CapturedProgram } from './image-resources.js';
import { memoryRefused } from './memories.js';

/**
 * servers - the class servers COM starts beside the process that asked for
 * one: the executable its command line names, run with -Embedding until it
 * exits.
 */

/**
 * @param {Record<string, any>} deps  the parts of the process it works on, by the names `app.js`
 *     gives them; asked for, since they are made or set later:
 *     `current`, `noteMachines`, `runOptionsNow`, `runProcesses`,
 *     `stand`, `standingBeside`
 */
export function classServers(deps){
    const {
        bindLogLevels, build, events, processGone, newProcessIds, ownSound, retire, serving,
    } = deps;
    const {
        current, noteMachines, runOptionsNow, runProcesses, stand, standingBeside,
    } = deps;

    /**
     * As in CreateProcess, use the quoted path or the shortest existing
     * filename at a word boundary.
     * @param {any} parent @param {string} command
     * @param {boolean} [worker] whether the server will read its bundle in its own worker
     * @returns {Promise<{ path: string,
     *     image: Uint8Array | CapturedProgram | import('../system/laid-image.js').BodiesPlace
     *     | import('../layers/loader/internal/pe.js').FileBytes } | null>}
     */
    const serverImage = async(parent, command, worker = false)=>{
        const text = command.trim();
        /** @type {string[]} */
        const candidates = [];
        if (text.startsWith('"'))
        {
            const end = text.indexOf('"', 1);
            candidates.push(end > 0 ? text.slice(1, end) : text.slice(1));
        }
        else
        {
            for (let at = text.indexOf(' '); at > 0; at = text.indexOf(' ', at + 1))
            {
                candidates.push(text.slice(0, at));
            }
            candidates.push(text);
        }
        for (const path of candidates.flatMap(one=>(/\.[^\\.]+$/.test(one)
            ? [one] : [one, `${one}.exe`])))
        {
            const image = await parent.readImage(path, worker).catch(
                (/** @type {unknown} */ error)=>{
                    if (memoryRefused(error))
                    {
                        throw error;
                    }
                    return null;
                });
            if (image)
            {
                return { path, image };
            }
        }
        return null;
    };

    /**
     * Starts a class's server beside the process that asked for it, with
     * `-Embedding` after its command line as COM starts one, and runs it
     * alongside every other process until it exits. The page sees and
     * drives the server while it stands, as it does a child run beside its
     * parent.
     *
     * @param {any} parent @param {{ command: string, clsid: string, service?: string }} request
     * @returns {Promise<number>} its exit code
     */
    const startServer = async(parent, request)=>{
        const found = await serverImage(parent, request.command);
        if (!found)
        {
            events.emit('divergence', { api: 'COM',
                detail: `the server ${request.command} of ${request.clsid} is not on the volume` });
            return -1;
        }
        const capture = found.image instanceof CapturedProgram ? found.image : null;
        let sound;
        let ids;
        let server;
        try
        {
            sound = ownSound();
            ids = newProcessIds();
            server = await build({
                executable: capture ? capture.result() : found.image,
                imagePath: found.path,
                // A service starts on its image's line alone.
                commandLine: request.service ? request.command.trim()
                    : `${request.command.trim()} -Embedding`,
                ...request.service ? { service: request.service } : {},
                ...ids,
                audio: sound.options,
                startedBeside: true,
            });
        }
        finally
        {
            capture?.dispose();
        }
        sound.announce(server);
        // A line of processes of its own: a server that starts a child and
        // waits on it, or hands over to another image, is run the way the
        // program the page started is.
        const line = { current: server, main: false, service: request.service ?? null };
        serving.add(line);
        const listed = { id: ids.processId, image: found.path, beside: /** @type {true} */ (true),
            diagnostics: (/** @type {boolean} */ whole)=>
                (whole ? line.current.debug.tables() : line.current.diagnostics()),
            read: (/** @type {number} */ address, /** @type {number} */ length)=>
                line.current.debug.read(address, length),
            hook: (/** @type {number} */ address, /** @type {any} */ how)=>
                line.current.debug.hook(address, how) };
        standingBeside().add(listed);
        noteMachines()();
        events.emit('process-server', { image: found.path, clsid: request.clsid });
        stand()(server);
        bindLogLevels();
        let code = -1;
        try
        {
            code = await runProcesses()(runOptionsNow(), line, true);
        }
        catch (e){
            // A run the page ended or stopped under it is no failure of the server.
            if (!['disposed', 'stopped'].includes(/** @type {any} */ (e)?.reason))
            {
                events.emit('error', { reason: 'server', error: e });
            }
        }
        standingBeside().delete(listed);
        const over = await retire(line.current, code);
        serving.delete(line);
        noteMachines()();
        await line.current.dispose();
        over();
        processGone(line.current);
        sound.giveBack();
        stand()(current());
        bindLogLevels();
        events.emit('process-server-exit', { image: found.path, code });
        return code;
    };

    return {
        serverImage, startServer,

    };
}
