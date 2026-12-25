/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Contract of the Bottlify module system.
 *
 * The single place where the shapes of a module, a host, and diagnostics are
 * defined. This file contains only JSDoc types - it exports nothing at runtime.
 */

/**
 * Module's answer to a diagnostics request.
 * @typedef {Object} ModuleDiagnostics
 * @property {string} name       Module name.
 * @property {string} version    Module version.
 * @property {"created"|"ready"|"disposed"} status Current module state.
 * @property {Object<string, any>} [metrics] What it counts; no walk of what grows.
 * @property {() => Object<string, any>} [whole] The metrics that take a walk, for a report.
 * @property {string[]} [issues] Detected problems; empty means all good.
 */

/**
 * Public API of a module. An arbitrary record of callable members that other
 * modules are allowed to call (through `requireApi`).
 *
 * @typedef {Record<string, any>} ModuleApi
 */

/**
 * Module configuration. Serializable data, validated by the module in `create`.
 *
 * @typedef {Object} ModuleConfig
 */

/**
 * Module definition registered in the registry.
 *
 * @typedef {Object} BottlifyModule
 * @property {string} name                  Unique module name within the package.
 * @property {string} version               Module version.
 * @property {readonly string[]} requires   Interfaces the module consumes
 *                                          (interfaces only, never implementations).
 * @property {(config: ModuleConfig | null, host: ScopedModuleHost) => Promise<ModuleApi>} create
 * @property {() => ModuleDiagnostics} diagnostics  Required (master plan §7.3).
 * @property {() => Promise<void>} dispose          Resource release.
 */

/**
 * The view a module has on the system: only interfaces from its own `requires`
 * plus its own provision. Shared singletons between modules are forbidden.
 *
 * @typedef {Object} ScopedModuleHost
 * @property {(name: string) => ModuleApi} requireApi  Get the API of a required module.
 * @property {(name: string, api: ModuleApi) => void} provide  Register own API.
 */

/**
 * A built instance of @bottlify/core.
 *
 * @typedef {Object} CoreInstance
 * @property {BottlifyModule[]} modules  Modules included in the build (creation order).
 * @property {(name: string) => ModuleApi} api  Public API of a module by name.
 * @property {(only?: string | null, whole?: boolean) => ModuleDiagnostics[]} diagnostics
 *           Diagnostics of all modules, or of the one named; `whole`, with what takes a walk.
 * @property {() => Promise<void>} dispose  Stop all modules in reverse order, once: a call
 *           while it runs or after waits for the same teardown.
 */

// Intentionally no runtime exports: types are used through JSDoc-import.
