/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whose memory a stack of WebKit's asked for: from the frames, nearest first, to an owner's name
 * (`ownerOf`), and a record of stacks to a table by owner (`byOwner`).
 *
 * A frame's text has the types of its arguments, so a rule is asked of the function's own name
 * alone (`nameOf`). What only gives memory out - malloc, a Vector, a HashMap - is nobody; the first
 * frame that means something is the owner, and what the compilers make in flight is told by the
 * plan further out: B3 serves wasm and JavaScript alike.
 */

/**
 * The qualified name of a frame's function, with no result, arguments, template's arguments or
 * place in a file: `JSC::Wasm::BBQPlan::work` of `JSC::Wasm::BBQPlan::work(...) (Plan.cpp:9)`.
 *
 * @param {string} frame
 */
export function nameOf(frame){
    const text = frame.replace(/ \([^()]*:(\d+|\?)( \(discriminator \d+\))?\)$/, '')
        .replace(/\[(clone|abi:)[^\]]*\]/g, '').replaceAll('(anonymous namespace)', 'anon')
        .replace(/operator(\(\)|<<=?|>>=?|<=>|<=?|>=?|->\*?)/g, 'operator_');
    let name = '';
    let depth = 0;
    for (const letter of text)
    {
        depth -= letter === '>' || letter === ')' ? 1 : 0;
        name += depth === 0 && !')>'.includes(letter) && !'<('.includes(letter) ? letter : '';
        depth += letter === '<' || letter === '(' ? 1 : 0;
    }
    // The result's type, before the name; `const` and the like after it.
    const words = name.replace(/::\{lambda.*$/, '').trim().split(/\s+/)
        .filter(word=>!/^(const|&|&&|\*|noexcept|volatile)$/.test(word));
    const at = words.findIndex(word=>word.startsWith('operator'));
    return (at >= 0 ? words[at] : words.at(-1) ?? '').replace(/^[*&]+/, '');
}

/** What gives memory out or holds it for another, and the ways of calling a function. */
const NOBODY = new RegExp([
    '^(operator|_+[a-z]|pas_|bmalloc|Gigacage|std::|start_thread|clone3?$|\\?+$|0x[0-9a-f]+$)',
    '^(malloc|calloc|realloc|free|memalign|posix_memalign|aligned_alloc|mmap(64)?|mremap)$',
    '^(allocate|try_allocate|alloc|reallocate|mi_|tc_|g_(malloc|slice|realloc|new|try))',
    '^WTF::(?!MetaAllocator)',
    '^JSC::(ExecutableAllocator|ExecutableMemoryHandle|AssemblerBuffer|AssemblerDataImpl)::',
].join('|'));

/** The plan a frame far out belongs to: whom a compiler works for. */
const PLANS = /** @type {[RegExp, string][]} */ ([
    [/^JSC::Wasm::(OMGPlan|OSREntryPlan|parseAndCompileOMG)/, 'wasm: OMG'],
    [/^JSC::Wasm::(BBQPlan|parseAndCompileBBQ)/, 'wasm: BBQ'],
    [/^JSC::Wasm::(IPIntPlan|parseAndCompileMetadata)/, 'wasm: interpreter'],
    [/^JSC::Wasm::(EntryPlan|StreamingPlan)/, 'wasm: module'],
    [/^JSC::FTL::/, 'JavaScript: FTL'],
    [/^JSC::DFG::/, 'JavaScript: DFG'],
    [/^JSC::(BaselineJITPlan|JIT)(::|$)/, 'JavaScript: baseline'],
    [/^JSC::Yarr::/, 'JavaScript: regular expressions'],
    [/^JSC::(InlineCacheCompiler|PolymorphicAccess|StructureStubInfo)::/,
        'JavaScript: inline caches'],
]);

/**
 * The owners by the nearest frame that means something, the first rule that knows it. `true`: the
 * compiler's work, named by the plan it is for; `null`: this frame says nothing, the next one is
 * asked.
 *
 * @type {[RegExp, string | true | null][]}
 */
const OWNERS = [
    // Made machine code, whoever it is for, is told by its plan.
    [/^JSC::(LinkBuffer|AssemblyHelpers|CCallHelpers|MacroAssembler|AbstractMacroAssembler)/, true],
    [/^WTF::MetaAllocator/, 'the pool of machine code: its accounts'],
    [/^JSC::(B3|ScratchRegisterAllocator|RegisterAtOffsetList|PCToCodeOriginMap)/, true],
    // Wasm: what stays, by what it is of.
    [/^JSC::Wasm::(FunctionIPIntMetadataGenerator|IPIntGenerator|IPIntCallee|IPIntControlType)/,
        'wasm: interpreter, a function\'s metadata'],
    [/^JSC::Wasm::(BBQCallee|BaselineData|CallProfile|MergedProfile|TierUpCount)/,
        'wasm: BBQ, kept of a function'],
    [/^JSC::Wasm::(OptimizingJITCallee|OMGCallee|OMGOSREntryCallee)/,
        'wasm: OMG, kept of a function'],
    [/^JSC::Wasm::(BBQJITImpl|BBQDisassembler|OMGIRGenerator)/, true],
    [/^JSC::Wasm::(FunctionParser|ParserBase|CompilationContext|InliningDecision|InliningNode)/,
        true],
    [/^JSC::Wasm::(JSToWasm|WasmToJS|wasmToJS|createJSToWasm|wasmToWasm|Thunks|CallInformation)/,
        'wasm: thunks in and out'],
    [/^JSC::Wasm::EntryPlan::generate/, 'wasm: thunks in and out'],
    [/^JSC::Wasm::(CalleeGroup|Module::getOrCreateCalleeGroup)/,
        'wasm: a module\'s functions list'],
    [/^JSC::Wasm::(TypeInformation|TypeDefinition|RTT|RecursionGroup|Subtype|FunctionSignature)/,
        'wasm: types'],
    [/^JSC::Wasm::(SectionParser|ModuleInformation|EntryPlan|StreamingParser|BranchHints|Module)/,
        'wasm: module, its description and bytes'],
    [/^JSC::(createSourceBufferFromValue|getWasmBufferFromValue|WebAssemblyModuleConstructor)/,
        'wasm: module, its description and bytes'],
    [/^JSC::Wasm::(Table|FuncRefTable|ExternOrAnyRefTable|Global|tableGrow)/, 'wasm: tables'],
    [/^JSC::(Wasm::Memory|Wasm::MemoryHandle|BufferMemoryHandle|BufferMemoryManager)/,
        'wasm: memory'],
    [/^JSC::(JSWebAssembly|WebAssembly)/, 'wasm: instances and their JavaScript objects'],
    [/^JSC::Wasm::(BBQPlan|OMGPlan|OSREntryPlan|IPIntPlan|Plan|Worklist|Callee|JITCallee)/, true],
    [/^JSC::Wasm::/, true],
    // JavaScript.
    [/^JSC::(InlineCache|PolymorphicAccess|PolymorphicCall|StructureStubInfo|AccessCase)/,
        'JavaScript: inline caches'],
    [/^JSC::(CallLinkInfo|DirectCallLinkInfo|GCAwareJITStubRoutine|SharedJITStub)/,
        'JavaScript: inline caches'],
    [/^JSC::(MarkedBlock|BlockDirectory|LocalAllocator|PreciseAllocation|MarkedSpace)/,
        'JavaScript: the heap\'s cells'],
    [/^JSC::[A-Za-z]*(Subspace|AlignedMemoryAllocator)(::|$)/, 'JavaScript: the heap\'s cells'],
    [/^JSC::(Heap|SlotVisitor|MarkStack|MarkingConstraint|GCSegmentedArray|WeakBlock|WeakSet)/,
        'JavaScript: the collector\'s own'],
    [/^JSC::(ArrayBuffer|SharedArrayBufferContents|GenericTypedArrayView)/,
        'JavaScript: array buffers'],
    [/^JSC::(CodeBlock|MetadataTable|UnlinkedMetadataTable|BaselineJITCode|BaselineJITData)/,
        'JavaScript: a function\'s bytecode and profile'],
    [/^JSC::(Unlinked|BytecodeGenerator|InstructionStream|CodeCache|Cached|FunctionExecutable)/,
        'JavaScript: a function\'s bytecode and profile'],
    [/^JSC::(ScriptExecutable|ExpressionInfo|LLInt)/,
        'JavaScript: a function\'s bytecode and profile'],
    [/^JSC::(Parser|ASTBuilder|Lexer|ParserArena|SourceProvider|VariableEnvironment)/,
        'JavaScript: source and its parse'],
    [/^JSC::(DFG|FTL|JIT|BaselineJITPlan|Yarr)(::|$)/, true],
    [/^JSC::(Structure|PropertyTable|StructureTransitionTable|WatchpointSet|InlineWatchpoint)/,
        'JavaScript: shapes of objects'],
    [/^JSC::/, 'JavaScript: other'],
    // The page around it.
    [/^(WebGPU|WebCore::WebGPU|WebCore::GPU|WebKit::WebGPU|WebKit::RemoteGPU|PAL::WebGPU)/,
        'WebGPU'],
    [/^(dawn|tint|wgpu|vk[A-Z]|vulkan|lvp_|gallium|llvm|mesa)/i, 'WebGPU'],
    [/^IPC::/, 'messages between WebKit\'s processes'],
    [/^(WebCore|WebKit|Inspector|PAL)::/, 'the page (WebCore, WebKit)'],
    [/^(gst_|Gst|g_|gdk_|gtk_|cairo_|sk[A-Z]|Sk[A-Z]|hb_|Fc[A-Z]|icu)/, 'the page\'s libraries'],
];

/** What a frame's owner is where the table has none for its work. */
const inFlight = (/** @type {string} */ plan)=>`${plan}, a compile's own`;

/**
 * The owner of memory a stack asked for.
 *
 * @param {string[]} frames  "function (file:line)", the nearest first
 * @returns {string}  `unknown: ` and the nearest name that means something, where no rule knows one
 */
export function ownerOf(frames){
    const names = frames.map(nameOf).filter(name=>name !== '' && !NOBODY.test(name));
    for (let at = 0; at < names.length; at++)
    {
        const found = OWNERS.find(([rule])=>rule.test(names[at]))?.[1];
        if (found === true)
        {
            for (const name of names.slice(at))
            {
                const plan = PLANS.find(([rule])=>rule.test(name));
                if (plan)
                {
                    return inFlight(plan[1]);
                }
            }
            return inFlight(names[at].startsWith('JSC::Wasm::')
                ? 'wasm: a compiler' : 'a compiler');
        }
        if (found)
        {
            return found;
        }
    }
    return `unknown: ${names[0] ?? nameOf(frames[0] ?? '') ?? ''}`;
}

/**
 * A record of stacks by owner, the most bytes first, each with its largest places by name.
 *
 * @param {{ bytes: number, pieces?: number, resident?: number, frames: string[] }[]} stacks
 * @param {number} [places]
 */
export function byOwner(stacks, places = 3){
    /** @type {Map<string, { owner: string, bytes: number, pieces: number, resident: number,
     *     places: Map<string, number> }>} */
    const owners = new Map();
    for (const { bytes, pieces = 0, resident = 0, frames } of stacks)
    {
        const owner = ownerOf(frames);
        const one = owners.get(owner)
            ?? { owner, bytes: 0, pieces: 0, resident: 0, places: new Map() };
        owners.set(owner, one);
        one.bytes += bytes;
        one.pieces += pieces;
        one.resident += resident;
        const place = frames.map(nameOf).filter(name=>name !== '' && !NOBODY.test(name))
            .slice(0, 2).join(' < ');
        one.places.set(place, (one.places.get(place) ?? 0) + bytes);
    }
    return [...owners.values()].sort((a, b)=>b.bytes - a.bytes).map(one=>({ ...one,
        places: [...one.places].sort((a, b)=>b[1] - a[1]).slice(0, places) }));
}
