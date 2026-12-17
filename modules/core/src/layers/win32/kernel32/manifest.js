/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { streamDecoder, utf16be, utf16le, utf8 } from '../../../system/text.js';
import { byteOf, GuestSpan } from '../../../system/byte-source.js';

/** @typedef {import('../../../system/byte-source.js').ByteSource} ByteSource */

/**
 * Assembly manifests: the XML an activation context is built from.
 *
 * What is read is what a context answers for: the assembly's identity, the
 * files it has and the window classes they register, the assemblies it
 * depends on, the run level, the compatibility and settings sections, and a
 * publisher policy's binding redirects. A manifest Windows refuses is refused
 * with the reason -- one that is not XML, a root that is not an asm.v1, v2 or
 * v3 `<assembly manifestVersion="1.0">`, anything after the root, a file
 * without a name, UTF-16 without its byte order mark, a run level given
 * twice. An element or attribute nothing here reads is passed over, where
 * Windows refuses one it does not know: a manifest refused here is a program
 * that does not start, which costs more than a check of a malformed one.
 */

/** The namespaces an assembly's root may be in. */
const ASSEMBLY_NAMESPACES = new Set([
    'urn:schemas-microsoft-com:asm.v1',
    'urn:schemas-microsoft-com:asm.v2',
    'urn:schemas-microsoft-com:asm.v3',
]);
/** The namespace an activatableClass must declare. */
const WINRT_NAMESPACE = 'urn:schemas-microsoft-com:winrt.v1';

/**
 * @typedef {Object} Identity
 * @property {string} name
 * @property {string | null} type
 * @property {number[] | null} version  four parts, or null when none was given
 * @property {string | null} processorArchitecture
 * @property {string | null} publicKeyToken
 * @property {string | null} language
 */

/**
 * A COM class a manifest declares: a file's comClass, or the assembly's
 * clrClass (`runtime` set), with its ProgIDs.
 *
 * @typedef {Object} ComClass
 * @property {string} clsid
 * @property {string | null} tlbid
 * @property {string} threadingModel
 * @property {string | null} progid  the class's own ProgID
 * @property {string[]} progids  every ProgID it answers to, its own first
 * @property {Record<string, string>} misc  miscStatus attributes, by name
 * @property {string | null} [name]  a CLR class's name
 * @property {string | null} [runtime]  a CLR class's runtime version
 */

/**
 * An interface's proxy-stub a manifest declares: a file's comInterfaceProxyStub,
 * or the assembly's comInterfaceExternalProxyStub.
 *
 * @typedef {Object} ProxyStub
 * @property {string} iid
 * @property {string | null} name
 * @property {string | null} tlbid
 * @property {string | null} numMethods
 * @property {string | null} baseInterface
 * @property {string | null} proxyStubClsid32
 */

/**
 * @typedef {Object} ManifestFile
 * @property {string} name
 * @property {string | null} loadFrom
 * @property {{ name: string, versioned: boolean }[]} windowClasses
 * @property {ComClass[]} [comClasses]
 * @property {ProxyStub[]} [proxyStubs]
 * @property {{ tlbid: string, version: string, helpdir: string, resourceid: string | null,
 *     flags: string }[]} [typelibs]
 * @property {{ name: string, threadingModel: string }[]} [activatableClasses]
 */

/**
 * @typedef {Object} Manifest
 * @property {Identity | null} identity
 * @property {ManifestFile[]} files
 * @property {{ identity: Identity, optional: boolean, delayed: boolean }[]} dependencies
 * @property {boolean} noInheritable
 * @property {{ level: number, uiAccess: boolean } | null} runLevel
 *     ACTCTX_REQUESTED_RUN_LEVEL: 1 as invoker, 2 highest available, 3 administrator.
 * @property {{ supportedOs: string[], maxVersionTested: string[] }} compatibility
 * @property {Map<string, { namespace: string, value: string }>} settings
 * @property {{ oldVersion: [number[], number[]], newVersion: number[] }[]} redirects
 *     A publisher policy's bindingRedirects, for the assembly it names.
 * @property {Identity | null} redirectsFor
 * @property {ProxyStub[]} [externalProxyStubs]
 * @property {{ clsid: string, name: string, runtime: string }[]} [clrSurrogates]
 * @property {ComClass[]} [clrClasses]
 */

/**
 * @typedef {Object} XmlElement
 * @property {string} name       the local name
 * @property {string | null} prefix
 * @property {string | null} namespace  as declared or inherited; null when the prefix is undeclared
 * @property {Map<string, string>} attributes  by local name, xmlns declarations left out
 * @property {XmlElement[]} children
 * @property {string} text       the character data directly inside it
 */

/**
 * A manifest can cross a frame in its byte order mark or a character.
 * Finish decoding before any lookup can return control to the program.
 * @param {ByteSource} bytes @param {number} first @param {number} second
 */
function decode(bytes, first, second){
    const little = first === 0xff && second === 0xfe;
    const big = first === 0xfe && second === 0xff;
    const skip = little || big ? 2 : first === 0xef && second === 0xbb
        && bytes.length >= 3 && byteOf(bytes, 2) === 0xbf ? 3 : 0;
    if (bytes.length === skip)
    {
        return '';
    }
    if (bytes instanceof GuestSpan)
    {
        const { guest, address, length } = bytes;
        const span = guest.contiguous(address + skip, length - skip);
        if (!span)
        {
            const decoder = streamDecoder(little ? 'utf-16le' : big ? 'utf-16be' : 'utf-8');
            return guest.foldBytes(address + skip, length - skip,
                (text, _offset, part)=>text + decoder.decode(part), '') + decoder.end();
        }
        return (little ? utf16le : big ? utf16be : utf8).decode(span);
    }
    return (little ? utf16le : big ? utf16be : utf8).decode(skip ? bytes.subarray(skip) : bytes);
}

/** @param {string} text */
const unescape = text=>text.replace(/&(lt|gt|amp|quot|apos|#x[0-9a-f]+|#\d+);/gi, (_, what)=>{
    const named = /** @type {Record<string, string>} */ (
        { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" })[what.toLowerCase()];
    if (named !== undefined)
    {
        return named;
    }
    const code = what[1] === 'x' || what[1] === 'X' ? parseInt(what.slice(2), 16)
        : parseInt(what.slice(1), 10);
    return String.fromCodePoint(code);
});

/**
 * One XML document's root element, or the reason it is not one.
 *
 * @param {string} text
 * @returns {XmlElement | string}
 */
export function parseXml(text){
    let at = 0;
    /** @type {XmlElement | null} */
    let root = null;
    /** @type {{ element: XmlElement, scope: Map<string, string> }[]} */
    const open = [];
    const nameOf = /^([A-Za-z_][\w.-]*)(?::([A-Za-z_][\w.-]*))?/;
    while (at < text.length)
    {
        const lt = text.indexOf('<', at);
        const chunk = text.slice(at, lt < 0 ? text.length : lt);
        if (chunk.trim() !== '')
        {
            if (open.length === 0)
            {
                return 'character data outside the root';
            }
            open[open.length - 1].element.text += unescape(chunk);
        }
        else if (open.length > 0)
        {
            open[open.length - 1].element.text += chunk;
        }
        if (lt < 0)
        {
            break;
        }
        if (text.startsWith('<?', lt))
        {
            const end = text.indexOf('?>', lt);
            if (end < 0)
            {
                return 'an unterminated processing instruction';
            }
            at = end + 2;
            continue;
        }
        if (text.startsWith('<!--', lt))
        {
            const end = text.indexOf('-->', lt);
            if (end < 0)
            {
                return 'an unterminated comment';
            }
            at = end + 3;
            continue;
        }
        if (text.startsWith('<![CDATA[', lt))
        {
            const end = text.indexOf(']]>', lt);
            if (end < 0 || open.length === 0)
            {
                return 'misplaced character data';
            }
            open[open.length - 1].element.text += text.slice(lt + 9, end);
            at = end + 3;
            continue;
        }
        if (text.startsWith('<!', lt))
        {
            const end = text.indexOf('>', lt);
            if (end < 0 || root !== null)
            {
                return 'a misplaced declaration';
            }
            at = end + 1;
            continue;
        }
        if (text[lt + 1] === '/')
        {
            const end = text.indexOf('>', lt);
            const closing = end < 0 ? '' : text.slice(lt + 2, end).trim();
            const top = open.pop();
            const spelled = top ? (top.element.prefix ? `${top.element.prefix}:` : '')
                + top.element.name : null;
            if (end < 0 || spelled !== closing)
            {
                return `a closing tag that does not match: ${closing}`;
            }
            at = end + 1;
            continue;
        }
        // A start tag: its name, its attributes, and whether it closes itself.
        const named = nameOf.exec(text.slice(lt + 1));
        if (!named)
        {
            return 'a tag without a name';
        }
        if (open.length === 0 && root !== null)
        {
            return 'an element after the root';
        }
        let cursor = lt + 1 + named[0].length;
        /** @type {Map<string, string>} */
        const raw = new Map();
        let selfClosing = false;
        for (;;)
        {
            const space = /^\s*/.exec(text.slice(cursor));
            cursor += space ? space[0].length : 0;
            if (text.startsWith('/>', cursor))
            {
                selfClosing = true;
                cursor += 2;
                break;
            }
            if (text[cursor] === '>')
            {
                cursor += 1;
                break;
            }
            const attribute = /^([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/
                .exec(text.slice(cursor));
            if (!attribute || space?.[0] === '')
            {
                return 'a malformed attribute';
            }
            if (raw.has(attribute[1]))
            {
                return `the attribute ${attribute[1]} twice`;
            }
            raw.set(attribute[1], unescape(attribute[3] ?? attribute[4] ?? ''));
            cursor += attribute[0].length;
        }
        const parentScope = open.length > 0 ? open[open.length - 1].scope : new Map();
        const scope = new Map(parentScope);
        /** @type {Map<string, string>} */
        const attributes = new Map();
        for (const [key, value] of raw)
        {
            if (key === 'xmlns')
            {
                scope.set('', value);
            }
            else if (key.startsWith('xmlns:'))
            {
                scope.set(key.slice(6), value);
            }
            else
            {
                attributes.set(key.includes(':') ? key.slice(key.indexOf(':') + 1) : key, value);
            }
        }
        const prefix = named[2] === undefined ? null : named[1];
        /** @type {XmlElement} */
        const element = {
            name: named[2] ?? named[1],
            prefix,
            namespace: scope.get(prefix ?? '') ?? null,
            attributes,
            children: [],
            text: '',
        };
        if (open.length > 0)
        {
            open[open.length - 1].element.children.push(element);
        }
        else
        {
            root = element;
        }
        if (!selfClosing)
        {
            open.push({ element, scope });
        }
        at = cursor;
    }
    if (open.length > 0)
    {
        return `an element left open: ${open[open.length - 1].element.name}`;
    }
    return root ?? 'no element';
}

/**
 * A version as its four parts, or null for one that is not `a.b.c.d` of
 * numbers that fit in 16 bits.
 *
 * @param {string | undefined} text
 */
function parseVersion(text){
    if (text === undefined)
    {
        return null;
    }
    const parts = text.trim().split('.');
    if (parts.length !== 4 || parts.some(part=>!/^\d{1,5}$/.test(part) || Number(part) > 65535))
    {
        return null;
    }
    return parts.map(Number);
}

/** @param {number[]} a @param {number[]} b */
export const compareVersions = (a, b)=>{
    for (let at = 0; at < 4; at++)
    {
        if (a[at] !== b[at])
        {
            return a[at] < b[at] ? -1 : 1;
        }
    }
    return 0;
};

/**
 * An assemblyIdentity element's identity, or the reason it is not one.
 *
 * @param {XmlElement} element
 * @returns {Identity | string}
 */
function identityOf(element){
    const get = (/** @type {string} */ key)=>element.attributes.get(key) ?? null;
    const name = get('name');
    if (name === null || name === '')
    {
        return 'an assembly identity without a name';
    }
    const versionText = element.attributes.get('version');
    const version = parseVersion(versionText);
    if (versionText !== undefined && version === null)
    {
        return `a version that is not four numbers: ${versionText}`;
    }
    return {
        name, type: get('type'), version, processorArchitecture: get('processorArchitecture'),
        publicKeyToken: get('publicKeyToken'), language: get('language'),
    };
}

/** What requestedExecutionLevel's level says, as ACTCTX_REQUESTED_RUN_LEVEL. */
const RUN_LEVELS = new Map([
    ['asinvoker', 1], ['highestavailable', 2], ['requireadministrator', 3],
]);

/**
 * A manifest, or the reason Windows would not build a context from it.
 *
 * @param {ByteSource} bytes
 * @returns {{ manifest: Manifest } | { refused: string }}
 */
export function parseManifest(bytes){
    const first = bytes.length > 0 ? byteOf(bytes, 0) : -1;
    const second = bytes.length > 1 ? byteOf(bytes, 1) : -1;
    if (bytes.length >= 2 && (first === 0 || second === 0))
    {
        return { refused: 'UTF-16 without a byte order mark' };
    }
    // A resource is padded out with NULs, which end the text rather than follow it.
    const text = decode(bytes, first, second);
    const end = text.indexOf('\0');
    const root = parseXml(end < 0 ? text : text.slice(0, end));
    if (typeof root === 'string')
    {
        return { refused: root };
    }
    if (root.name !== 'assembly' || !ASSEMBLY_NAMESPACES.has(root.namespace ?? ''))
    {
        return { refused: 'the root is not an assembly in the asm.v1, v2 or v3 namespace' };
    }
    if (root.attributes.get('manifestVersion') !== '1.0')
    {
        return { refused: 'the manifest version is not 1.0' };
    }
    /** @type {Manifest} */
    const manifest = {
        identity: null, files: [], dependencies: [], noInheritable: false, runLevel: null,
        compatibility: { supportedOs: [], maxVersionTested: [] }, settings: new Map(),
        redirects: [], redirectsFor: null,
    };
    for (const child of root.children)
    {
        switch (child.name)
        {
            case 'assemblyIdentity': {
                const identity = identityOf(child);
                if (typeof identity === 'string')
                {
                    return { refused: identity };
                }
                if (manifest.identity !== null)
                {
                    return { refused: 'two assembly identities' };
                }
                manifest.identity = identity;
                break;
            }
            case 'noInheritable':
            case 'noInherit':
                manifest.noInheritable = true;
                break;
            case 'file': {
                const file = fileOf(child);
                if (typeof file === 'string')
                {
                    return { refused: file };
                }
                manifest.files.push(file);
                break;
            }
            case 'dependency': {
                const refused = readDependency(child, manifest);
                if (refused !== null)
                {
                    return { refused };
                }
                break;
            }
            case 'trustInfo': {
                const refused = readTrust(child, manifest);
                if (refused !== null)
                {
                    return { refused };
                }
                break;
            }
            case 'compatibility':
                for (const application of child.children.filter(node=>node.name === 'application'))
                {
                    for (const os of application.children)
                    {
                        const id = os.attributes.get('Id');
                        if (os.name === 'supportedOS' && id)
                        {
                            manifest.compatibility.supportedOs.push(id.toLowerCase());
                        }
                        else if (os.name === 'maxversiontested' && id)
                        {
                            manifest.compatibility.maxVersionTested.push(id);
                        }
                    }
                }
                break;
            case 'comInterfaceExternalProxyStub':
                (manifest.externalProxyStubs ??= []).push(proxyStubOf(child));
                break;
            case 'clrSurrogate':
                (manifest.clrSurrogates ??= []).push({
                    clsid: child.attributes.get('clsid') ?? '',
                    name: child.attributes.get('name') ?? '',
                    runtime: child.attributes.get('runtimeVersion') ?? '',
                });
                break;
            case 'clrClass':
                (manifest.clrClasses ??= []).push({ ...comClassOf(child),
                    name: child.attributes.get('name') ?? null,
                    runtime: child.attributes.get('runtimeVersion') ?? null });
                break;
            case 'application':
                for (const settings of child.children.filter(node=>node.name === 'windowsSettings'))
                {
                    for (const setting of settings.children)
                    {
                        manifest.settings.set(setting.name, { namespace: setting.namespace ?? '',
                            value: setting.text.trim() });
                    }
                }
                break;
            default:
                // description, COM and CLR redirections, and whatever else:
                // nothing here answers for them.
                break;
        }
    }
    return { manifest };
}

/**
 * A file element: its name, where it loads from, its window classes.
 *
 * @param {XmlElement} element
 * @returns {ManifestFile | string}
 */
function fileOf(element){
    const name = element.attributes.get('name');
    if (!name)
    {
        return 'a file without a name';
    }
    /** @type {ManifestFile} */
    const file = { name, loadFrom: element.attributes.get('loadFrom') ?? null, windowClasses: [] };
    for (const child of element.children)
    {
        if (child.name === 'windowClass')
        {
            const className = child.text.trim();
            if (className === '')
            {
                return 'a window class without a name';
            }
            file.windowClasses.push({ name: className,
                versioned: (child.attributes.get('versioned') ?? 'yes').toLowerCase() !== 'no' });
        }
        else if (child.name === 'activatableClass')
        {
            if (child.namespace !== WINRT_NAMESPACE)
            {
                return 'an activatable class outside the WinRT namespace';
            }
            (file.activatableClasses ??= []).push({ name: child.attributes.get('name') ?? '',
                threadingModel: child.attributes.get('threadingModel') ?? '' });
        }
        else if (child.name === 'comClass')
        {
            (file.comClasses ??= []).push(comClassOf(child));
        }
        else if (child.name === 'comInterfaceProxyStub')
        {
            (file.proxyStubs ??= []).push(proxyStubOf(child));
        }
        else if (child.name === 'typelib')
        {
            (file.typelibs ??= []).push({
                tlbid: child.attributes.get('tlbid') ?? '',
                version: child.attributes.get('version') ?? '',
                helpdir: child.attributes.get('helpdir') ?? '',
                resourceid: child.attributes.get('resourceid') ?? null,
                flags: child.attributes.get('flags') ?? '',
            });
        }
    }
    return file;
}

/**
 * A comClass or clrClass element: the class, its threading model, its
 * ProgIDs and its misc status.
 *
 * @param {XmlElement} element
 * @returns {ComClass}
 */
function comClassOf(element){
    const get = (/** @type {string} */ key)=>element.attributes.get(key) ?? null;
    const progid = get('progid');
    /** @type {Record<string, string>} */
    const misc = {};
    for (const key of ['miscStatus', 'miscStatusIcon', 'miscStatusContent',
        'miscStatusThumbnail', 'miscStatusDocPrint'])
    {
        const value = get(key);
        if (value !== null)
        {
            misc[key] = value;
        }
    }
    return {
        clsid: get('clsid') ?? '', tlbid: get('tlbid'), threadingModel: get('threadingModel') ?? '',
        progid, misc,
        progids: [...progid === null ? [] : [progid], ...element.children
            .filter(node=>node.name === 'progid').map(node=>node.text.trim())],
    };
}

/**
 * A comInterfaceProxyStub or comInterfaceExternalProxyStub element.
 *
 * @param {XmlElement} element
 * @returns {ProxyStub}
 */
function proxyStubOf(element){
    const get = (/** @type {string} */ key)=>element.attributes.get(key) ?? null;
    return { iid: get('iid') ?? '', name: get('name'), tlbid: get('tlbid'),
        numMethods: get('numMethods'), baseInterface: get('baseInterface'),
        proxyStubClsid32: get('proxyStubClsid32') };
}

/**
 * A dependency element's assemblies, and a policy's binding redirects.
 *
 * @param {XmlElement} element @param {Manifest} manifest
 * @returns {string | null} the reason it is refused
 */
function readDependency(element, manifest){
    for (const dependent of element.children.filter(node=>node.name === 'dependentAssembly'))
    {
        const node = dependent.children.find(child=>child.name === 'assemblyIdentity');
        if (!node)
        {
            continue;
        }
        const identity = identityOf(node);
        if (typeof identity === 'string')
        {
            return identity;
        }
        const redirects = dependent.children.filter(child=>child.name === 'bindingRedirect');
        if (redirects.length > 0)
        {
            manifest.redirectsFor = identity;
            for (const redirect of redirects)
            {
                const [from, to = from] = (redirect.attributes.get('oldVersion') ?? '').split('-');
                const low = parseVersion(from);
                const high = parseVersion(to);
                const target = parseVersion(redirect.attributes.get('newVersion'));
                if (!low || !high || !target)
                {
                    return 'a binding redirect without versions';
                }
                manifest.redirects.push({ oldVersion: [low, high], newVersion: target });
            }
            continue;
        }
        manifest.dependencies.push({
            identity,
            optional: (dependent.attributes.get('optional') ?? '').toLowerCase() === 'yes',
            delayed: (dependent.attributes.get('allowDelayedBinding') ?? '').toLowerCase()
                === 'true',
        });
    }
    return null;
}

/**
 * trustInfo's requested run level, given once in the whole manifest.
 *
 * @param {XmlElement} element @param {Manifest} manifest
 * @returns {string | null} the reason it is refused
 */
function readTrust(element, manifest){
    for (const security of element.children.filter(node=>node.name === 'security'))
    {
        for (const privileges of security.children
            .filter(node=>node.name === 'requestedPrivileges'))
        {
            for (const level of privileges.children
                .filter(node=>node.name === 'requestedExecutionLevel'))
            {
                if (manifest.runLevel !== null)
                {
                    return 'a requested execution level twice';
                }
                const named = RUN_LEVELS.get((level.attributes.get('level') ?? '').toLowerCase());
                if (named === undefined)
                {
                    return 'an execution level that is none';
                }
                manifest.runLevel = { level: named,
                    uiAccess: (level.attributes.get('uiAccess') ?? '').toLowerCase() === 'true' };
            }
        }
    }
    return null;
}

/**
 * An identity as an encoded assembly identity: the name, then each attribute
 * given, in the order of their names, as `key="value"`.
 *
 * @param {Identity} identity
 */
export function encodeIdentity(identity){
    /** @type {[string, string][]} */
    const attributes = [];
    if (identity.language && identity.language !== '*')
    {
        attributes.push(['language', identity.language]);
    }
    if (identity.processorArchitecture)
    {
        attributes.push(['processorArchitecture', identity.processorArchitecture]);
    }
    if (identity.publicKeyToken)
    {
        attributes.push(['publicKeyToken', identity.publicKeyToken]);
    }
    if (identity.type)
    {
        attributes.push(['type', identity.type]);
    }
    if (identity.version)
    {
        attributes.push(['version', identity.version.join('.')]);
    }
    return [identity.name, ...attributes.map(([key, value])=>`${key}="${value}"`)].join(',');
}

/**
 * Whether an assembly found answers a dependency on `wanted`: the same name,
 * and every other attribute both give the same, `*` matching anything; the
 * version exactly, when the dependency names one.
 *
 * @param {Identity} wanted @param {Identity} found
 */
export function identityMatches(wanted, found){
    const same = (/** @type {string | null} */ a, /** @type {string | null} */ b)=>
        a === null || b === null || a === '*' || b === '*' || a.toLowerCase() === b.toLowerCase();
    return wanted.name.toLowerCase() === found.name.toLowerCase()
        && same(wanted.processorArchitecture, found.processorArchitecture)
        && same(wanted.publicKeyToken, found.publicKeyToken)
        && same(wanted.language, found.language)
        && (wanted.version === null || found.version === null
            || compareVersions(wanted.version, found.version) === 0);
}
