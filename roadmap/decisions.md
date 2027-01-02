# Decisions

Behaviour this project chose rather than derived from a specification, plus the handful of
standing rules that came out of measuring a real title rather than reading code. Bottlify is under
no obligation to match any particular reimplementation of Windows: what a program observes is the
contract, and where no published expectation exists, or a different answer serves this engine
better, that is a choice, defended here on its merits, revisited when something argues against
it. A bug is not a decision; a bug goes in the code and gets fixed, and an open one is tracked on
the project's task board.

Each entry is dated to the commit that made the call (or, where a later commit corrected it, both).
Nothing here is rewritten to say something different than what was actually decided; a decision
later reconsidered is recorded as reconsidered.

## A. Win32, COM and the loader

**A1. DirectDraw refuses a 15- or 24-bit display mode.** `SetDisplayMode` answers
`DDERR_INVALIDMODE` for 15 and 24 bpp; there is no conformance expectation either way, and this
layer has no three-byte pixel path to create such a surface with. Revisit if a title is found that
treats the refusal as fatal. *2026-09-07, `94e7f597`.*

**A2. This build announces itself as hardware, with transform and lighting.** `GetCaps` reports a
real 3D hardware device (plus a software rasteriser and a T&L device, in that enumeration order)
because there is a real GPU underneath and programs of this era branch on the claim: an
emulation-only enumeration reads as "no accelerator" and sends them into software rendering or a
refusal. A capability bit claimed here is a promise the renderer has to honour, so this grows only
as the renderer does. *2026-09-07, `94e7f597`.*

**A3. `_allmul`/`_alldiv`/`_allrem`/`_aulldiv`/`_aullrem` pop their own 16 argument bytes
(stdcall), against a published spec that calls them cdecl.** The spec's own C implementation is
declared `WINAPI`, and real compiled call sites emit four pushes with no cleanup after: two
sources against one, so the spec is the one not believed. If this is ever wrong the symptom is a
stack skewed by 16 bytes with nothing pointing at the cause; remove all five rather than adjust
them if it is ever suspected. *2026-09-07, `94e7f597`.*

**A4. `_allshl`/`_allshr`/`_aullshr` are not exported at all**, rather than shipped as a wrong
shift: the trap stub already overwrites the operand before any handler runs, so a shift of "the
stub left behind" is worse than an unresolved import. A save-before-trap variant is the known fix,
worth building the day a program actually imports them. *2026-09-07, `94e7f597`.*

**A6. ANSI→Unicode widening in ntdll ignores the code page** (byte-for-byte, correct only below
0x80). `kernel32/locale.js` already has a real single-byte decoder that isn't threaded through yet.
*2026-09-07, `94e7f597`.*

**A7. Only `SystemBasicInformation` and `ProcessBasicInformation`/`ProcessDebugPort` are
answered**; every other information class is refused with a status rather than filled with
invented numbers. A refusal is a message; a fabricated structure is a wrong answer that propagates.
*2026-09-07, `94e7f597`.*

**A8. There is one user, called "User".** `GetUserNameA` answers a constant because there is one
account and no way to become another; it exists at all because some programs refuse to start
without a name. *2026-09-07, `94e7f597`.*

**A9. The boot ROM installs thirty-two interrupt vectors, not two hundred and fifty-six.** A full
table was tried and reverted: a vector fired during protected-mode entry and landed in a halting
stub, which reads as a hang, worse than a loud refusal. *2026-09-07, `94e7f597`.*

**A10. Direct3D 7's format and capability lists are narrower than the era's hardware, on
purpose.** `EnumTextureFormats`/`EnumZBufferFormats` name only what the renderer implements, and
`d3d7/caps.js` claims only the cull modes, compares, blends, stage ops, filters and address modes
the pipeline actually has: no fog, stencil, lighting, bump mapping, cube maps or W-buffer. A
capability bit is a promise; claiming one the renderer can't honour sends a program down a fast
path to a wrong picture instead of a slow path to a right one. Grows only when the renderer grows.
*2026-09-07, `765d7866`.*

**A11. Direct3D 8 refuses shaders, cube maps, volume textures, palettes, extra swap chains, the
hardware cursor, `GetFrontBuffer` and `ProcessVertices`, rather than pretending to support them**:
the same A10 rule. The sharpest case is shaders: the renderer skips any draw with one bound, so
accepting `CreateVertexShader` would put a program on a path where every draw silently vanishes.
Multisampling is accepted and silently dropped everywhere (aesthetic, not structural); the gamma
ramp and clip planes are stored state with no effect and report zero capability so a checking
program is told the truth. `GetDeviceCaps` still writes an almost entirely zero `D3DCAPS8`:
known and unfixed, contradicts A2 for a program that branches on it. *2026-09-07, `ea288f16`.*

**A12. Every COM interface method in this engine is stdcall, with the interface pointer first on
the stack, not thiscall.** Established against real compiled binaries: twelve call sites read
instruction-by-instruction across five images, plus a census where two COM-only libraries show 24
and 30 stack-passed call sites and zero register-passed ones, against the same binaries emitting
thousands of register-form calls for their own C++ virtual calls. This corrected an earlier wrong
assumption that no test caught, because the harness's own vtables agreed with the mistake: a
convention is not verified by a test written against the same assumption. `Convention.THISCALL`
is kept, unused, only because a `msvcp` C++ runtime on the porting list genuinely needs it one day.
*2026-09-07, `ea288f16`.*

**A13. Withdrawn: no image file stays on the host, the program's no more than a library's.** An
image's resources, headers, import slots and exports are read where it lies in guest memory, as
Windows reads them (`image-resources.js`, `sectionImageInformation` over the mapping's first page, the
.NET header where it lies), and a library drops its file and mapped copy once bound (`app.js`,
`library.mapped = null`). The program's file is handed once to the process that is built from it
(`runRoot`'s `readImage`, the worker's start message), and dropped on both threads as the process is
built: its import slots as the file left them are taken by the loader before it binds them
(`load`'s `unbound`) and used once for the PEB/IAT restore, and the file's length, which a mapping
does not hold, is kept as a number for NtQuerySection. What a mapping does not hold (a section's raw
data past its virtual size, an overlay, the certificate table) is read from the file system when
asked, never from a kept file. `watchBuffers` lists a program file only while it is held
(`loader`, `program file`); a listing of it after the process is built is a copy kept. The file
goes through a start as a `LentFile`, which is emptied then: the options it comes in are copied on
the way, and JavaScriptCore keeps what an async function held over an `await` as long as anything
made in it, so clearing the last copy left five behind in Safari. A second
`run()` of the same root program finds none to hand over and says so (a divergence, `did not
start`): one run, one process of the root.
*2026-09-07, `ea288f16`; withdrawn for libraries 2026-11-30; for the program 2026-11-30.*

**A15. `DllMain`'s third argument is 1 (only its non-nullness is contractual) for a program-import
load, and would be NULL for `LoadLibrary`.** A real library's archive code built its hash table
twice, once for itself and once (wrongly) for the dynamic-load path, when told the wrong thing,
silently corrupting every later lookup. `DLL_PROCESS_DETACH` carries the same distinction and will
matter once detach is implemented. *2026-09-08, `43aad592`.*

**A16. A named Win32 object (event, mutex) is destroyed, and its name released, when its last
handle closes**, checked on every named create, not cached. Needed for the create-check-close-
create-again single-instance idiom to work at all. *2026-09-08, `43aad592`.*

**A17. `VirtualAlloc` places a reservation on a 64 KiB boundary**, matching the granularity
`GetSystemInfo` reports, because an allocator that recovers its segment from the top bits of a
page-aligned base corrupts silently if handed a merely page-aligned one. Costs address space, the
resource this engine has most of. *2026-09-08, `43aad592`.*

**A18. A device's cursor advances on the run loop's own clock, not only when the guest calls
in.** A program is entitled to hand a buffer to a wave device and spin on its `WHDR_DONE` flag
without ever polling an API (measured at 80% of one real title's instructions sitting on that
spin). Generalised: anything a guest can wait on without making a call has to be driven from the
scheduler. *2026-09-08, `33c69c47`.*

**A19. A COM method receives its arguments with the `this` pointer already stripped**:
`bridge/internal/vtable.js`'s own contract. Two seams (DirectSound, DirectInput) were written as
though it hadn't been, reading every argument one slot late, and their own test fixtures agreed
with the bug instead of the bridge. Both now drive the real vtable publisher by slot number rather
than a stand-in. *2026-09-08, `33c69c47`.*

**A20. DirectShow answers, and answers that it cannot render** (`RenderFile` →
`VFW_E_CANNOT_RENDER`, `Run` queues `EC_ERRORABORT`) rather than hiding the file so the program
never asks. A program that plays a cinematic sits in a modal loop until the graph reports an
outcome; with no graph and no error, that loop never exits. *2026-09-08, `33c69c47`.*

**A21. The guest's clock is credited with the wall time a slice actually took, not just the
slices the guest ran.** Everything between two slices (the yield, the mix, the polls) used to
pass on the wall clock without moving virtual time, so a device paced by that clock (a
`DirectSound` cursor) never finished a buffer for a title that spins on it instead of waiting.
Capped at a quarter second so a genuine stall (a fetch, a hidden tab) isn't handed to the program
as time it spent. The time-stamp counter, and QueryPerformanceCounter made of it, goes on inside a
turn from the moment of the last credit under the same cap (`system/guest-time.js`), so a credit is
no step in it. *2026-09-08, `33f251d6`; revised 2026-12-22.*

**A22. `WM_NCCREATE` and then `WM_CREATE` are sent when a window is made.** A window procedure
does its real setup in `WM_CREATE`; without it a window looks real and does nothing. `WM_NCCREATE`
was at first left out, because it meant running guest code twice from one host call with the
second starting while the first unwound; creation has since come to chain the CBT hook,
`WM_CREATE`, `WM_SIZE` and `WM_MOVE` each after the previous one's answer, so that no longer held,
and a procedure that keeps `lpCreateParams` from `WM_NCCREATE` (a common way to bind a window to
its object) never got it. It is sent first now, and `FALSE` from it refuses the window, as user32's
message tests pin. *2026-09-08, `33f251d6`; revised 2026-09-26, `54c1d1f`.*

**A23. `DefWindowProc` does nothing with `WM_DESTROY`**, rather than posting a quit. Windows
programs destroy windows constantly (dialogs, tooltips, splash screens) and pass `WM_DESTROY` to
the default handler with nothing to add; posting a quit there ended the whole process on every one
of those. Ending the message loop is the main window's own `PostQuitMessage` call. *2026-09-08,
`33f251d6`.*

**A24. `SetTimer` makes a real timer, due against the guest's own clock, and `WM_TIMER` is
synthesised when a program asks for a message and finds nothing else**, the way Windows does it,
so a long handler doesn't leave a backlog. Refusing outright, tried first, is indefensible once
there is a clock to be due against. *2026-09-08, `33f251d6`.*

**A25. A DirectShow graph with nothing to play finishes at once (`EC_COMPLETE`), rather than
`RenderFile` refusing outright.** A program checking `RenderFile`, releasing the graph it can't use
and arming its own caption timer unconditionally then dereferences a pointer it already freed:
refusing correctly still crashes it. An empty graph takes the same "finished" path a real film
does. *2026-09-08, `33f251d6`.*

**A26. A thread handle is waitable: `WaitForSingleObject` treats a thread as an object that
signals once and stays signalled on ending**, nothing taken from it so a second join doesn't hang
forever. *2026-09-08, `33f251d6`.*

**A27. Every field a structure declares gets written, never a partial table of "the fields anyone
fills in."** `D3DCAPS8` was tabulated as a handful of fields and every one was in the wrong offset:
the real maximum texture size landed on the repeat-limit field and read as zero, so a program
halving a texture until it fit halved it forever (97% of one measured profile on that one
instruction). A partial table is not a partial implementation; it's a wrong one. *2026-09-08,
`33f251d6`.*

**A28. A Direct3D device's per-draw state (render state, transforms, stream/index sources, the
vertex shader handle, buffer lock/unlock) lives in a guest-memory block the guest writes directly,
and the host trusts none of it.** The block is one-way (guest writes it; host only mirrors its own
state into it), untrusted (every device-method entry diffs the whole block against the host's copy
and replays each difference through the real setter, so validation stays centralised), and counted
(the block tallies what it absorbed so the saving is a measured number, not a belief). What the
fast path can't do (an unknown state, a shader handle, a held lock, a full ring) still falls to
the method's own trap. Measured on one title's menu; the block takes a dedicated memory page so
writing it never evicts compiled guest code sitting next to the routines that write it. *2026-09-10,
`109d90f6`.*

**A29. Video memory is a constant, the card's, that creating a surface or texture never reduces.**
`GetAvailableTextureMem` (Direct3D 8 and 9) and `GetAvailableVidMem` (DirectDraw) answer the same
number however much has been created, and WMI's `Win32_VideoController.AdapterRAM` gives the
same figure, where Wine's tests (`d3d9/tests/device.c`, `ddraw/tests/ddraw7.c` and its older
siblings) see it fall as render targets are made. A program
asks to size a cache, and what it does with a falling answer is evict and reload; here nothing is
ever evicted, because a texture's storage is the guest's own memory and its GPU copy lives as long
as it does, so a shrinking figure would make a program work around a pressure that does not exist.
Every card's figure sits below a signed 32-bit boundary so a caller treating it as signed cannot go
negative. Revisit if a program is found that checks the figure falls, or that refuses to run when
it doesn't. *Recorded 2026-09-26; the choice predates this repository's history (`7a469c3`).*

**A30. A frame is shown at the display's refresh, and a program is paced by the blanks of its own
raster.** `Present` reads the interval the program asked for (`seam/raster.js`): its frame is queued
for a blank of the guest's display mode, and its thread stops only with three frames waiting, as
behind a driver's flip chain; under `IMMEDIATE` it never stops. What the page shows does not pace
the program. Of the frames presented between two refreshes of the page's display only the newest is
copied to the canvas, as the display refreshes (`remote/screen-here.js`): the others would not be
seen, and each cost a copy of the screen and a submit. A program no faster than the display has each
frame put on the canvas by the frame's own commands. What this gives up: the count of frames a page
reads is of those presented, not of those seen. *Recorded 2026-09-26, when no path read the
interval; anew 2027-01-01.*

**A31. The Windows a machine reports is a bottle's setting, one of four, and XP SP3 by default.**
Some programs refuse a Windows older than they were written for and some one newer, so no single
answer serves every title: `createApp`'s `windows` option (and a bottle manifest's `windows` field)
picks one of `win2000`, `winxp`, `win7` and `win10`, each at the last service pack its release
had, and every place a program reads the version from answers that one (`docs/core/api.md`'s
`windows` option):

| choice | version | service pack | suite | profile layout |
|--------|---------|--------------|-------|----------------|
| `win2000` | 5.0.2195 | 4 | none | `Documents and Settings` |
| `winxp` | 5.1.2600 | 3 | `VER_SUITE_SINGLEUSERTS` | `Documents and Settings` |
| `win7` | 6.1.7601 | 1 | `VER_SUITE_SINGLEUSERTS` | `Users`, `ProgramData` |
| `win10` | 10.0.19045 | none | `VER_SUITE_SINGLEUSERTS` | `Users`, `ProgramData` |

All four are workstations (`VER_NT_WORKSTATION`) on `VER_PLATFORM_WIN32_NT`, a Professional
edition rather than a Home one (no `VER_SUITE_PERSONAL`), and 32-bit: `IsWow64Process` stays
FALSE and there is no `Program Files (x86)`. The Windows directory is `C:\WINDOWS` for all four,
2000 included, whose own setup chose `C:\WINNT`: a program asks `GetWindowsDirectory` rather than
assuming either, and one directory keeps the system volume and every path under it the same.
The temporary directory (`GetTempPath`, `TEMP`, `TMP`) is `C:\WINDOWS\TEMP` for all four as well,
where Windows keeps one per user under the profile: XP's is the short
`C:\DOCUME~1\User\LOCALS~1\Temp`, and this volume has no 8.3 names, so the long path would put its
spaces into every command line an installer builds from it unquoted. Revisit once the volume
answers short names.
`win10` answers `GetVersion`, `GetVersionEx` and `VerifyVersionInfo` with the newest Windows the
program declares, 6.2 when it declares nothing newer, as Windows 8.1 and later do; the process
block, `RtlGetVersion`, the registry and a system library's file version keep the truth. A system
library's file version is `major.minor.build.0`: the service pack's own revision number is not
modelled. A hive restored from a run under another setting has its version values and shell
folders written over at start (a bottle's setting can change between runs), where every other
value a program wrote is kept.

XP SP3 is the default because the installers a title of the era carries accept it and the engine
already is it: the DirectX June 2010 redistributable's setup refuses anything below XP SP2, and
kernel32 already exports SP2's additions, such as `EncodePointer` and `IsWow64Process`; a
machine exporting SP2's interface while claiming no service pack contradicts itself. It is also
old enough that a program written for 2000 or 98 still recognises it, where a version check
written before 7 existed may not recognise 7 or 10. *2026-09-26, the commit adding
`kernel32/versions.js`.*

*Reconsidered:* the width is a setting of its own (`machine`, A64), and any of the four may be a
64-bit Windows: there `IsWow64Process` is TRUE of a 32-bit process, and `Program Files (x86)` and
`SysWOW64` are there. What is above of a 32-bit system holds for a 32-bit machine. The volume
still answers no short names, so the temporary directory stays. *2026-12-23.*

*Reconsidered:* what a run that names none gets is no longer XP but the Windows its program was made
for (`windows: 'auto'`): its manifest's or its header's, raised to one with every library and
function it imports. A program that asks for nothing later gets XP, as before. Since A346 a function
XP has not is refused on it, so XP for all would stop programs that ran. One bottle's programs may
run on different ones by this, whose profile folders differ; a bottle that keeps its user's files in
XP's names `winxp`. *2026-12-25.*

**A32. `CoGetDefaultContext` answers only for an apartment the caller can name.** For
`APTTYPE_CURRENT`, or the type of the apartment the calling thread is in, it hands out that
apartment's context; for `APTTYPE_MTA` it hands out the multithreaded apartment's context while
that apartment exists. Otherwise it answers `CO_E_NOTINITIALIZED`. That includes a
single-threaded apartment the caller is not in: several threads may each have one, and the type
alone does not say which is meant. An unknown type answers `E_INVALIDARG`. Wine leaves the call
a stub, and no conformance test pins down any of these answers. *2026-10-05.*

**A33. An installation's progress bar counts a file as its size in bytes, a registry value as
13200 ticks and a component as 24000, and its total is what this installation will do.** Windows
documents `INSTALLMESSAGE_PROGRESS` (a reset to a total, reports of ticks, the direction) but
not what anything is worth; the two fixed amounts are Wine's, and no published source gives
others. `InstallValidate` resets the bar to the files, values and components the
installation puts down, rather than the package's whole as Wine does, so a setup's own page
reaches its end when the installation does. A page shows the ratio of what is done to the total,
which these amounts set; revisit them if a program is found reading the ticks themselves.
*2026-10-07.*

**A34. A file's security is the descriptor Windows XP answers for a volume that keeps none.**
The volume has no ACLs, as FAT32 has none, and reports no `FILE_PERSISTENT_ACLS`: so
`GetNamedSecurityInfo` of a file answers a made-up descriptor whose owner and group are Everyone
and whose DACL is present and null, and `SetNamedSecurityInfo` succeeds and keeps nothing, so the
next read answers the same. A setup that reads a folder's DACL, merges an entry with
`SetEntriesInAcl` and writes it back goes through and changes nothing it could see. Not measured
against XP; revisit if a program is found that checks the DACL it wrote. *2026-10-07.*

*Reconsidered 2026-10-27:* the volume is NTFS and keeps security descriptors, reporting
`FILE_PERSISTENT_ACLS`, rather than a FAT32 volume that keeps none. `GetNamedSecurityInfo` and
`GetFileSecurity` answer a file the way NTFS answers one that inherited nothing and had none set
-- full control to the administrators, the system and the owner, the DACL present and not null --
and what a program sets with `SetNamedSecurityInfo`, `SetFileSecurity` or a `SECURITY_ATTRIBUTES`
at `CreateFile`/`CreateDirectory` is kept and answered back. A null DACL read back as full access
was the old call's weakness: a program that read a DACL, merged an entry and wrote it back could
not see its change take, and one that checked the DACL it wrote found the made-up one instead. The
descriptors are the run's, not a process's -- a setup writes one and a service reads it in another
process of the one run -- so they live in a store beside the hive for the run's lifetime; nothing
is written to the volume, so a later run starts fresh. The registry side of A34 (a key answered in
Windows' own shape, set accepted and kept nowhere) stands. *2026-10-27.*

*Reconsidered 2026-12-23:* a descriptor is kept under the file's number and not its path, so it
follows a rename and a hard link and a file made where one was deleted has the volume's own.

*Reconsidered 2026-12-23, the registry side:* a key keeps what is set on it for the run, by its
name, its handle or as it is made, in the same store under the key's number, so a key deleted and
made again has Windows' own shape. A key made inside another does not inherit its entries.

**A35. kernel32 exports the Windows 95 family's own calls, and each fails as it does when what it
reaches for is absent.** XP's kernel32 is believed (not checked against an XP export table) not to
export the flat-thunk helpers (`ThunkConnect32`, `FT_Thunk`, `FT_Exit*`, `MapLS`, `MapSL`,
`SMapLS*`, `SUnMapLS*`, `UnMapLS`), `RegisterServiceProcess`, `OpenVxDHandle`,
`CreateSocketHandle`, `SetHandleContext`, `ConvertToGlobalHandle` and
`MakeCriticalSectionGlobal`. Programs written for both families import them statically all the
same, and an image with an import the loader cannot bind does not start at all; so they are
exported, and answer as Windows 95 does without the 16-bit subsystem, the selector or the VxD they
need: the thunk does not connect, a pointer past 64 KiB gets no selector, no ring-0 handle is
made. A program that probes `GetProcAddress` for one of them to tell the families apart finds it
here and is told the failure when it calls; revisit if such a program is found to take a 9x path it
cannot finish. *2026-10-07.*

**A36. A removal that takes the last key out of an INI section takes the section too, and a
file it leaves empty goes.** The IniFile and RemoveIniFile tables say which line or tag to take
out, not what becomes of a heading left with nothing under it. Leaving it would keep the file,
and with it the folder the product made, after a removal that otherwise leaves nothing; so the
empty heading goes with its last key, and a file with nothing left in it is deleted. Not measured
against Windows; revisit if a program is found reading an empty section its setup left.
*2026-10-08.*

*Checked 2026-12-23:* Wine's msi test (action.c, `test_ini_values`) expects the emptied file gone
after `REMOVE=ALL`, on Windows; the heading of a section emptied in a file that keeps others is
still this project's choice.

**A37. An imported archive replaces a table whole; a merge leaves out only the tables that
conflict.** `MsiDatabaseImport` of a table the database already has replaces it, its columns
included, as the archive describes them; Wine keeps the old columns and replaces only the rows,
and no published source settles which Windows does. `MsiDatabaseMerge` checks every table's
schema before changing anything, merges each table without conflicting rows, and counts the
conflicts of the others in the error table; the two databases' code pages are not compared,
though the SDK says they should match. The summary's dates in an archive are read and written as
UTC. A session's read-only database refuses both. Not measured against Windows. *2026-10-08.*

**A38. The system folder's programs (msiexec, rundll32, regsvr32) are processes whose images
the engine makes, and the volume does not show them as files.** Installers, bootstrappers and
uninstall strings start them by name, and a bottle has no Microsoft binaries. A request for one in
`C:\WINDOWS\system32` (by full path, or by bare name through CreateProcess's documented search)
that the volume cannot answer starts a real process, whose image is a synthesised executable: its
entry point calls a routine of the engine's own library (`bottlify.dll`) and exits with the
answer. Each routine drives only the process's own exports (msi.dll's install calls,
LoadLibrary/GetProcAddress, MessageBox), so what it does is what those exports do. Such a program
starts in the directory its parent asked for, or else in the parent's current directory, as
Windows starts every child, since the paths on its command line are the parent's to mean; since
2026-10-30 every other child starts there too (a client that set its own directory and started
its helper with none had the helper look for its libraries in the wrong place). The volume reports no file at those paths
(`GetFileAttributes`, `FindFirstFile`, `SearchPath`, `GetFileVersionInfo` and `CreateFile` on
`system32\msiexec.exe` fail) because an entry would need bytes to read and a version resource
to answer, and no measured program has needed either. Revisit if a bootstrapper is found that
checks for msiexec.exe, or reads its version, before starting it; the answer then is a read-only
entry served from the synthesised image, not a file written to the volume. A file a bundle does
carry at that path always wins. *2026-10-08.*

*Reconsidered:* the condition came with the .NET Framework 4.5 and later setups, which refuse a
machine with no msiexec.exe in the system folder. The programs now stand as files where Windows
keeps them, by the rule of A41: found by an exact name, read as their synthesised image, given
way to by a file on the volume (`withSystemLibraries`, `kernel32/files.js`). *2026-12-23.*

**A39. Windows XP's Internet Explorer and Media Player are there, at Service Pack 3's versions,
without files.** Setups check them before installing what needs either: an IExpress package's
version check reads `shdocvw.dll` or `msdxm.ocx` in the system folder, others read the registry.
The XP description carries the browser's and the player's versions and the files that carry them
(`kernel32/versions.js`, `components`): GetFileVersionInfo answers those files with their own
versions, as it answers the engine's libraries with the system's, and the registry's `Internet
Explorer\Version` and `MediaPlayer\PlayerUpgrade\PlayerVersion` say the same, from the same
table. As with the system programs (A38), the volume shows no file at those paths. The numbers
are Service Pack 3's as published (IE 6.0.2900.5512, WMP 9.0.0.4503, msdxm.ocx 6.4.9.1133) and
were not read off a machine; the other Windows releases describe no components and answer as
before. *2026-10-08.*

**A40. Notepad is a system program, and the shell opens text files in it and hands addresses
to the page.** Setups show a readme by starting `C:\WINDOWS\Notepad.exe readme.txt` or by
asking ShellExecute to open the `.txt`, and a "visit our site" button by opening an address. On
the model of A38, `notepad.exe` in the Windows directory and the system folder is a synthesised
image whose routine reads the file through CreateFile/ReadFile (a UTF-16 or UTF-8 byte order
mark decides the encoding, the ANSI code page otherwise), shows it in a frame filled by a
multi-line edit control, and runs a message loop until the frame is closed; editing, saving and
printing (`/p`) are not offered. ShellExecute's open verb opens `.txt`, `.log`, `.ini`, `.inf`,
`.nfo` and `.diz` as XP's registry has them (`%SystemRoot%\system32\NOTEPAD.EXE %1`, the
file unquoted), and an `http`, `https`, `ftp` or `mailto` address, or the address a `.url`
shortcut holds, is handed to the page as an `open-url` event and answered with success, since
the machine reports a browser installed (A39). The frame is a class of the program's own, named
`Notepad` as the real one's is, whose procedure is DefWindowProcW's own address (so it is
moved, activated and closed as any window is), because the routine drives only exports a program
could call and writes no window procedure in guest code. *2026-10-08.*

**A41. The libraries the engine implements stand in the system folder as files, for the
questions asked before loading one.** A38 left the system folder empty of what the engine
supplies, to be revisited when a setup checked first; InstallShield 9's `UseDLL` does, with
FindFirstFile on `system32\Shell32.dll`, and stopped at "UseDLL failed". In the system folder a
name that is one of the engine's libraries, and is not a file on the volume, now answers
GetFileAttributes(Ex) and a FindFirstFile for that exact name as a file: archive, 64 KiB, dated
as Windows XP SP3's build (2008-04-14). A search with a wildcard lists the folder as it is, and
the name cannot be opened: what it holds is the engine's, not bytes; GetFileVersionInfo answers
such a library already (A39). The system programs stay as A38 has them. Revisit if a program
reads a system library's bytes or enumerates the folder to find one. *2026-10-08.*

Planned to change (status: partly done; 2026-10-27, checked 2026-12-23): the libraries and the
system programs of A38 are served from their synthesised images. Left, with a file explorer: icon
resources of the project's own drawing, and a wildcard search that lists them, so ExtractIcon,
SHGetStockIconInfo and a shortcut's icon read real ones. Until then Wine's checks of those icons
(shell32:shelllink, about 165 with the files') are counted as divergences under A38 and A41.

**A42. A thread's stack is at least a megabyte, whatever SizeOfStackReserve says.** The first
thread and every thread created with the image's default get `max(SizeOfStackReserve, 1 MiB)`.
A program linked for 64 KiB (the Call of Duty 2 demo) was measured reaching 70 KiB down its first
thread, inside a window procedure, and faulting below the mapped stack; the title is released to
run on Windows, so the linked figure is not a limit programs are held to there. A megabyte is the
linker's default and what Wine gives every thread as a floor. Not derived from a specification:
Windows' own rounding of a small reserve was not measured. Revisit if a program is found that
depends on a small stack ending where it was linked to end. *2026-10-10.*

**A43. Table fog through a vertex shader that writes oFog runs its curve over that oFog.**
With FOGTABLEMODE set, a draw through a vertex shader below model 3 is fogged per pixel by the
table curve over the shader's oFog when the shader wrote one, and over the depth (z) when it did
not. Wine's `fog_with_shader_test` rows for a shader with fog output under table fog expect the
depth instead, as measured on a GeForce 7600GS; programs of the shader-model-1 generation were
written against earlier drivers that took the curve over oFog, and set their range for it. Far
Cry writes oFog as one minus its own visibility and sets a LINEAR table range of 0 to 1: over
the depth every terrain pixel of a level came out the fog colour (measured 2026-10-10, browser,
graphics worker, SwiftShader); over oFog the range gives back the program's own factor. A shader
without oFog has the curve run over the depth as the fixed function takes it: z under an affine
projection, w under a perspective one, by the projection set on the device. Far Cry's R300 path
writes no oFog and sets LINEAR 30 to 350 in eye units for its shader draws, the range its NV2x
path computes into oFog itself; over z, which never leaves 0..1, its world was drawn without
fog and its far forest dark (reports 2026-10-12, Chrome on macOS). A program written for later
drivers, which take the curve over the depth whatever the shader wrote (Wine's
`fog_with_shader_test`, measured on a GeForce 7600GS; `test_fog`), runs with the graphics setting
`driverRules: 'current'` (docs/core/configuration.md); `'legacy'` is the default, since the
programs that leave fog to this stage at all are of the earlier generations. Either way the depth
is z or w as the projection says, the projection set on the device even under a shader (Wine's
d3d9 `test_fog`), and the z is the vertex's own, not the depth with the device's bias in it:
Windows answers either the vertex's output z or the pixel's z with D3DRS_DEPTHBIAS in depth
units, and WebGPU's bias is in steps of a format the program did not choose. *2026-10-10,
the case without oFog 2026-10-12, the depth's z and w 2026-11-06.*

**A44. Under a vertex shader, a 1.0 to 1.3 pixel shader's projective read divides by w.**
D3DTTFF_PROJECTED on a stage a `ps_1_1` to `ps_1_3` reads divides that stage's coordinates
before the read. Without a vertex shader the divisor is the last coordinate the count names,
which is what the fixed function produced; under a vertex shader the shader writes all four,
and the drivers of the shader-model-1 era divided by w whatever count the flags named. Wine
divides by the count's last component in either case. Prince of Persia: Warrior Within's water
writes (u w, v w, w, w) from its vertex shader (z equal to w, so that a driver dividing by
either reads the same place) and sets D3DTTFF_COUNT2 | D3DTTFF_PROJECTED: divided by y, the
screen copy it refracts was read far outside itself and the water drawn in stripes; divided by
w, as by the default here, it is water (the person's run, 2026-10-13, browser, graphics worker,
Parallels GPU). Windows divides by w too, under either driver rules: Wine's later d3d9
`test_texture_transform_flags` shows the fixed vertex stage putting the count's last component in
w and every projected read dividing by w, so this is no longer a departure and `driverRules`
does not change it. *2026-10-13, both rules 2026-11-06.*

**A45. A pre-transformed vertex with a negative RHW is clipped behind the eye only where the
runtime clipped it.** A Direct3D 7 or 6 vertex buffer that ProcessVertices transformed with
D3DVOP_CLIP, made without D3DVBCAPS_DONOTCLIP, keeps its vertices' clip codes, and a draw from it
without D3DDP_DONOTCLIP, under D3DRENDERSTATE_CLIPPING, is clipped by the runtime against the
view volume. Such a draw here takes each RHW back as its clip w, a negative one included, so
the rasteriser clips the triangle at the eye: the same volume, in homogeneous space. Every
other pre-transformed draw takes an RHW of zero or less as w one: the rasterisers of that
generation took the screen position as given, and only the runtime's clipping kept a vertex
behind the eye off the screen. Wine divides the position by every non-zero RHW, so clips such
a vertex in every draw. Half-Life's Direct3D renderer (through IDirect3DDevice3) processes its
world with D3DVOP_CLIP and draws the buffer indexed: taken at w one, every wall behind the
camera was drawn as spikes across the screen (the person's run, 2026-10-13, browser, graphics
worker, Parallels GPU). `driverRules: 'current'` clips behind the eye in every pre-transformed
draw, as Wine does. *2026-10-13.*

**A46. Under Direct3D 8 a vertex format draws through the fixed function's pixel stage, whatever
1.0 to 1.3 pixel shader is bound.** A draw whose vertex shader is a vertex format (no vertex shader
handle) is drawn by the texture stage states, a bound `ps_1_1` to `ps_1_3` left aside (a
`ps_1_4`, the generation Wine's `cnd_test` runs over a vertex format, is run); the binding itself stays, and
GetPixelShader answers it. Wine runs the bound shader over the fixed vertex stage. Need for Speed:
Hot Pursuit 2 keeps the pixel shader its car's last pass set (its own state cache is cleared
each frame without SetPixelShader(0), and its menus are drawn through vertex formats), and that
shader adds the specular colour and takes its alpha from the diffuse: run over the menus, the
screen came out white, then, with the specular default corrected, its text as solid boxes; with
the pixel stage the texture stages set, the menus, the car select and the race HUD are what the
game draws (the person's run, 2026-10-16, browser, graphics worker, Parallels GPU). The same
game is listed with severe graphics issues under Wine. `driverRules: 'current'` runs the bound
shader, as Wine does. *2026-10-16.*

**A47. A thread is told of the images in load order, the program first, each image's TLS
callbacks before its entry point; its end, of the images the other way round, each still callbacks
first.** The documentation says every attached library's entry point is called with
`DLL_THREAD_ATTACH` on the new thread and with `DLL_THREAD_DETACH` on the one ending, and Wine's
loader test that a library's TLS callback hears both; neither says where the program's own TLS
callbacks fall among the libraries, nor the order within one image on the way out. The attach is
the order this loader already makes the process's attach in (`synthesiseProcessInit`), so a
thread starts from what the first thread started from. On the way out an image's TLS callbacks
still go first: a static runtime's are its `thread_local` destructors, and its entry point's
detach frees the per-thread data they may still use. *2026-10-18.*

**A48. `DisableThreadLibraryCalls` on a library with static thread-local storage answers TRUE,
and the library goes on being told of threads.** The documentation says both that the call fails
for such a library and that it "does not perform any optimizations" for it; the notifications go on
either way, since its TLS callbacks build each thread's `thread_local` objects. Of the two answers
TRUE is the one no library is broken by: one that fails its attach on FALSE would not load. Any
other loaded module is honoured, its entry point and TLS callbacks told of no thread from then on.
*2026-10-18.*

**A49. The last thread to end by `ExitThread` or by returning is not told its own detach: the
libraries hear `DLL_PROCESS_DETACH`, lpvReserved non-NULL, on that thread, as `ExitProcess` tells
them.** The documentation says the last thread's exit ends the process and that a library hears
`DLL_PROCESS_DETACH` with lpvReserved non-NULL when the process ends; it does not say whether the
last thread's own detach comes first. Two threads that end at once each find the other still
standing and are both told their own detach; the process then ends with no thread left, and the
libraries hear nothing more: the end of a process whose threads are gone, not one that called
`ExitProcess`. *2026-10-18.*

**A50. The process's end tells the images the other way round from their attach, each image's
TLS callbacks before its entry point, the program's own callbacks last.** The PE format says a TLS
callback is called with `DLL_PROCESS_DETACH` when the process ends and with the same arguments as
`DllMain`; Microsoft documents that `ExitProcess` calls each attached library's entry point, with
lpvReserved non-NULL, and Wine's loader test that a library's callback hears `DLL_PROCESS_DETACH`
from `FreeLibrary`. Nothing published says where a callback falls among the entry points on the
way out, nor where the program's, which has no entry point after it. This loader attaches the
program's callbacks first (A47), so they are told last: whatever they tear down (a static
runtime's `thread_local` objects of the first thread) outlives every library that might still use
it, and the process's end is the exact mirror of its start, as a thread's end is of its start.
Within an image the callbacks still go first, as in A47. lpvReserved is 1 at the process's end and
NULL at `FreeLibrary`, as for the entry point. *2026-10-18.*

**A51. A library loaded at run time gets its TLS whether or not it has an entry point, and is
refused when it cannot.** Since Vista Windows gives such a library a slot, every thread's block
and its callbacks, which Wine's loader test checks (`test_import_resolution`, cases 0 and 3); the
test also notes that Windows "doesn't consistently call tls init functions on dlls without entry
points". Here the callbacks are called for such a library, as the startup stub calls them for one
the program imports: the image asked for them, and a callback that runs is the case no runtime is
broken by. A library loaded with `DONT_RESOLVE_DLL_REFERENCES`, or a program loaded by name, gets no
TLS, as the test expects. Its index is the loader's own numbering, not one of `TlsAlloc`'s slots
(A65): the lowest one no loaded image holds. A library for whose block not every thread has room
is refused as one whose import is missing is (`LoadLibrary` answers NULL), as Windows fails a load
it cannot give TLS to. *2026-10-18; the index narrowed by A65, 2026-10-30.*

**A52. A dynamic buffer the guest's DISCARD moves onto another storage takes along what it held
outside the range locked.** Direct3D 9 documents a DISCARD of a vertex or index buffer as giving
up the whole buffer's contents; a driver that renames hands back other memory, one that waits for
the GPU hands back the same. The host keeps a buffer's storage at a DISCARD, and the renderer
carries the old contents over into the GPU copy it renames (`webgpu/internal/buffers.js`): a game
that draws after a DISCARD what it wrote before it, past the range it locked, draws it right on a
driver that hands the same memory back. World of Warcraft's sky does so: it fills the end of its
ring, wraps the ring with DISCARD for the next batch and then draws the end. The guest's lock
routine, which moves the buffer onto a spare storage instead (`d3d8/storages.js`), copies the
bytes before and after the range locked from the storage left (`moveCopyCode`), so that both paths
give a program the same bytes; a DISCARD of the whole buffer copies nothing. The bytes copied are
counted (`moved.copied` in the device's shadow diagnostics). The price is a copy in the guest:
Call of Duty 4 locks part of its 4.5 MB skinning buffer with DISCARD every frame, and its moves
copied 25.5 GB in a run of 326 s (27 620 moves, three executors, the fake GPU). *2026-10-24.*

**A53. Each top-level window has a surface of its own, as Windows 7's desktop composes them; only
what follows from that differs from what Windows' messages say.** The window manager keeps a
picture per top-level window and the screen is composed from them, bottom to top, the way the
Desktop Window Manager composes a Windows 7 desktop (`windows.js` `surfaceOf`, `surfaces`). The
alternative, XP's model, keeps one screen and computes every window's visible region against the
windows above it, so that a window paints only where it is seen and is told to repaint whatever
another uncovers; with a surface per window none of that crosses windows, and a window moved over
another neither damages it nor sends it WM_PAINT. The scope is exactly what follows from the
surface: what a top-level window paints, when it is invalidated and repainted, and how it is
clipped against its siblings at the top level. Everything else follows Windows and is a gap where
it does not: the messages and their order, the WinEvents, activation and focus order, the CBT
hook's sequences. A difference in those is not this decision. *2026-10-26.*

**A54. The mount manager gives each volume an MBR disk's unique ID, one disk per drive letter.**
`IOCTL_MOUNTMGR_QUERY_POINTS` lists each drive by its letter and by its volume name, and both links
carry the volume's unique ID. There is no disk under the volumes to read one from, so the ID is
what an MBR partition's is, twelve bytes: the disk signature (the volume serial `drives.js`
reports) and the partition's offset, 1 MiB times the letter's place among the drives
(`mountPointsOf`). It is the same for a volume's two links and differs between volumes, which is
all a program comparing IDs asks; a GPT ID (`DMIO:ID:` and a GUID) would serve as well. *2026-10-26,
`08e7ceb`.*

**A55. Every time an open file reports is its last write.** The volume keeps one time per file,
when it was last written, and `NtQueryInformationFile` (Basic, NetworkOpen, All) and
`FileIdBothDirectoryInfo` give it as the creation, access, write and change times alike, as
`GetFileTime` and `GetFileInformationByHandle` already did. A creation time later than the write
time would be a contradiction a program can see; one earlier would be invented. *2026-10-26,
`08e7ceb`.*

**A56. A file's number on its volume is the FNV-1a hash of its full path, case folded.**
`GetFileInformationByHandle`'s file index, `FileInternalInformation` and a directory listing's
`FileId` are that one number (`filetime.js` `fileIndex`): the same for the same file however it
was opened, which is what a program comparing two handles asks, and different for different paths
but for a hash collision. NTFS numbers files by their place in the MFT, which nothing here has; a
rename gives a file another number here where NTFS keeps it. *2026-10-26, `08e7ceb`, `33a6087`.*

*Reconsidered 2026-10-27:* a file with hard links has one number under all its names: the hash of
the path its bytes are kept at, which is always one of its names. The number changes when that
name is renamed or deleted and another of its names keeps the bytes. A file with one name is
unchanged.

**A57. The engine's side-by-side store holds the Visual C++ 8 and 9 runtimes and Common Controls
6, each found where the bottle really has it.** A bottle carries no WinSxS, so an assembly a
program's manifest names -- Microsoft.VC80/VC90 .CRT, .OpenMP, .ATL, .MFC, Common-Controls 6 --
is answered by the engine's store when neither the bottle's own store nor the program's folder
has it: its DLLs are the engine's own where it has them (msvcr80, msvcp80, comctl32) and the
bottle's copy otherwise, from system32, the Windows folder or beside the program, and the
loader maps that copy at the assembly's WinSxS directory, where the runtime's own check expects
an installed runtime to be. A runtime the bottle has nowhere is no assembly, and the program does
not start, as on a Windows without that redistributable. The store answers for the newest
version of a major and minor version, as the runtimes' publisher policies do; a private assembly
must match the version asked for exactly. *2026-10-27.*

**A58. A manifest is refused only for what breaks its structure.** CreateActCtx and the loader
refuse a manifest that is not XML, a root that is not an asm.v1, v2 or v3 `<assembly
manifestVersion="1.0">`, anything after the root, a file without a name, UTF-16 without its byte
order mark, and a run level given twice. Windows also refuses an element or attribute it does
not know; that is not done here, as a refusal stops a program from starting while accepting
costs only a check of a malformed manifest. A resource padded with NULs is read up to them.
*2026-10-27.*

**A59. A program whose activation context cannot be built does not start.** When the program's
manifest names an assembly found nowhere (A57), the run ends before the first instruction with
`the side-by-side configuration is incorrect` and the `activation-context-failed` event, as
Windows ends it. A library loaded at run time whose own manifest cannot be satisfied is refused
as one that is missing. *2026-10-27.*

**A60. DeactivateActCtx refuses a cookie it cannot take off rather than raising.** Windows raises
STATUS_SXS_EARLY_DEACTIVATION for a frame under others without
DEACTIVATE_ACTCTX_FLAG_FORCE_EARLY_DEACTIVATION, and STATUS_SXS_INVALID_DEACTIVATION for a cookie
that is no frame of the thread; here the call fails with the matching error and the stack stays
as it was, so a program that gets a cookie wrong goes on. *2026-10-27.*

**A61. A font has no file behind it.** Faces are drawn through the browser, and none comes from
a file on the volume, so GetFontFileInfo answers the empty file Windows answers for a font added
from memory -- no time, no size, an empty path -- and GetFontFileData has no byte to give; Windows
names the face's file and reads it. GetFontRealizationInfo and GdiRealizationInfo answer the DC's
font by its handle as the instance id. *2026-10-27, `90ecc574`.*

**A63. A 64-bit process's window messages carry 32-bit WPARAM and LPARAM values.** The
message queue and every handler that sends, posts or answers a message keep its parameters as
the dwords a 32-bit process has; at 64 bits a value is widened as its type widens a 32-bit one,
a WPARAM (UINT_PTR) zero-extended and an LPARAM (LONG_PTR) sign-extended, when it reaches a
window procedure, a hook procedure (and the next one through CallNextHookEx) or a MSG, and an
LRESULT is sign-extended into RAX, a late one included. Every
pointer and handle the engine hands out lies below 2 GiB, so a pointer in either parameter
reaches the procedure whole and -1 is -1; a value that needs the high half of a quadword loses
it. Carrying quadwords through the queue would change every handler that reads a message;
revisit when a program is found that passes one. *2026-10-29.*

*Reconsidered:* the condition came with the space past 4 GiB, where a program's own image and
data lie. The dwords are kept, and what a 64-bit caller passed that they do not say rides beside
the message (`wide`, `common/pointers.js`) through every way of sending, the queue and MSG to the
procedure, the hook procedures and back in the LRESULT. One sent to another process still
carries the dwords alone; one posted there is whole. *2026-12-23.*

**A64. A run is on a 64-bit Windows when its first program is a 64-bit one.** A 64-bit process
needs a 64-bit Windows beneath it, and a 32-bit process started on that machine runs under WOW64:
it reads x86 from `GetSystemInfo` and x64 from `GetNativeSystemInfo`, `IsWow64Process` is TRUE
of it, the WOW64 directory is `C:\WINDOWS\SysWOW64`, and its environment sets
`PROCESSOR_ARCHITEW6432`. Every process of the run sees the one machine, its children in workers
too. A run whose first program is 32-bit stays on a 32-bit Windows, as every run was, unless the
caller asks for `machine: 'amd64'`: a 32-bit title that asks whether it is under WOW64 then
answers as on the machines it was written for, the ones of its era. The file system and the
registry are not redirected (no `System32` to `SysWOW64`, no `Wow6432Node`, no
`Program Files (x86)`). *2026-10-29.*

*Reconsidered:* the file system and the registry are redirected: a 32-bit process on a 64-bit
Windows reaches `SysWOW64` where it names `System32` (`kernel32/wow64-files.js`), `Wow6432Node`
under `HKLM\SOFTWARE`, and its program folder is `Program Files (x86)`. *2026-12-23.*

**A65. An image's thread-local index is the loader's, apart from TlsAlloc's slots, and slot 0 of
TlsAlloc's is taken before the program runs.** A thread has two arrays on Windows: the one
ThreadLocalStoragePointer names (`fs:[0x2c]`, `gs:[0x58]`), indexed by the number the loader
writes into each image's `_tls_index`, and `TlsSlots` in the thread's own block (`TEB+0xE10` at 32
bits, `TEB+0x1480` at 64), the 64 values `TlsGetValue` and `TlsSetValue` keep. Here, as there, the
program's own image is index 0 and the libraries with thread-local storage follow in the order they
are loaded, one loaded at run time taking the lowest index no loaded image holds; a compiler may
reach the program's own variables as `[fs:[0x2c]]` without reading `_tls_index`, as Call of Duty
4's executable does in its thread start. `TlsAlloc` never hands out slot 0, so `TlsGetValue(0)`
reads zero in a thread until the program writes it, as Wine's kernel32 thread test expects of
Windows, whose own libraries hold that slot. When the two arrays were one, reserving slot 0 moved
the program's block to index 1 and that executable found a null at index 0. *2026-10-30.*

**A66. A game platform's own servers are reached from the page only while the platform lets us,
and its first request to stop is honoured for everyone at once.** The GameHub extension
(`gamehub/` in the launcher, bottlify-ui) carries a page's requests to a platform -- Steam's connection managers, which
admit only their own and localhost origins, and its content servers, which send no CORS headers
-- by rewriting their headers with one ruleset a platform. Each ruleset is switched by the site's
own configuration (`config.json`'s `bridge`, `"steam": false`), read by the extension on every
page of the site, so turning one off needs no new release of the extension and reaches every
browser on its next page. On a platform's first request, by whatever channel, its ruleset is
switched off and we cooperate fully -- no workaround, no appeal first. Without GameHub (the
extension's name since) there are no stores: the launcher's server has no store path, and a store
switched off is simply absent. *2026-10-30; restated 2026-10-31.*

**A67. A Steam bottle is installed with its redistributables already applied, the app's own
prerequisite installers among them.** Steam downloads the depots an app names from other apps
(Steamworks Common Redistributables' Visual C++ and DirectX) and, on the first start, runs its
install scripts' programs silently. The download (`bottlify-ui/gamehub/tools/steam-install.mjs`) takes those depots
too -- an anonymous logon opens them -- and `@bottlify/core/steam`'s `redist.js` (run over a
directory by `bottlify-ui/gamehub/tools/steam-install.mjs`, over the bottle a page writes by an install in the browser) does
what the programs would at install time instead: it unpacks each one with the engine's cabinet and installer-database
readers and applies the packages inside by their tables -- the files of each component whose
condition holds into the bottle's system folders, its registry rows into the bottle's registry
-- rather than running a Burn bootstrapper and Windows Installer in the guest. DirectX's setup
has no package inside: its cabinets' Windows NT INFs are applied instead, each component's
libraries copied where the INF puts them for the bottle's machine, since the engine answers
DSETUP and D3DX 9 but not X3DAudio, XAPOFX, XAudio2, XACT, D3DCompiler or D3DX 10 and 11, which a
program imports and otherwise finds missing. A library the engine also answers stays the
engine's while its table covers what a program imports from it, and the COM servers are copied
and left to the bottle's first start to register, through RunOnce (A261). Beyond what Steam declares, every other program the app carries is read the same way, and a
package whose files all go into the Windows folder is applied too: an engine's prerequisite
installer (Unreal's `UE4PrereqSetup_x64.exe`), whose newer runtime the program's launcher checks
for and on Windows offers to install on the person's say-so; without it the bottle asks a
question the person cannot usefully answer. Packages are applied oldest product version first, so
the newest runtime's files and detection values are the bottle's. Revisit if a title's own
package installs into the Windows folder something that must not be there before it asks.
*2026-10-31.*
On a 64-bit machine the keys go where that Windows keeps them: a package's in its component's
view, and a Steam script's under Wow6432Node, which is where Steam writes them there (Steamworks'
InstallScripts page). *2026-12-23.*

**A68. A GLSL program's generic attribute 0 is the vertex position, and generic attributes alias
the conventional arrays.** OpenGL 2.0 lets an implementation alias them or not (section 2.7);
here they alias as `ARB_vertex_program`'s table says (1 the weight, 2 the normal, 3 the colour, 8
to 15 the texture coordinates), so one array state serves the assembly programs, GLSL and the
fixed pipeline. An attribute the program does not bind takes the lowest location free, the first
of them 0 unless the program reads `gl_Vertex`, and skips a location whose conventional array the
program also reads. *2026-10-31.*

**A69. A shader's info log reads `ERROR: <string>:<line>: <message>`, one line per error.** The
specification leaves the log's text to the implementation; this is the form most drivers of the
2.x era print and most loaders that show a log expect. A program that compiled has an empty log.
*2026-10-31.*

**A70. A framebuffer WebGPU cannot draw into answers `GL_FRAMEBUFFER_UNSUPPORTED`.** OpenGL 2.1
with `ARB_framebuffer_object` allows attachments of different sizes, separate depth and stencil
images, and depth textures; a WebGPU pass needs one size and one depth-stencil attachment. Each
of those cases is answered as unsupported, which the extension provides for, rather than drawn
partly. *2026-10-31.*

**A71. OpenGL calls accepted but not honoured, each said as a divergence.** An occlusion query
answers the viewport's area, all of it passing. A 3D texture is accepted up to 16 texels a side
and kept nowhere; a program that samples a `sampler3D` fails to link and its log says why.
`GL_MAX_SAMPLES` is 4 and a multisampled renderbuffer is drawn single-sampled.
`glBlitFramebuffer` copies colour alone. A program that only asks for them runs; one that depends
on their result draws without it. *2026-10-31.*

**A72. A 64-bit process's system modules leave out the exports that are i386 code alone.** An
export written as i386 guest code with neither an x86-64 form nor a host handler -- `_chkesp` and
`_EH_prolog` of the C runtimes, the __fastcall `RtlInterlockedPushListSList`,
`RtlActivateActivationContextUnsafeFast` and `RtlDeactivateActivationContextUnsafeFast` -- is not
in a 64-bit process's module, so a program that imports one is refused at load by name and
`GetProcAddress` answers NULL, rather than its i386 running as x86-64. x64 Windows has the first
three nowhere; it has the two activation-context calls, whose frame is laid out for 64-bit
pointers there, which this layer does not write. The app's diagnostics list what is left out
(`leftOutAt64`); revisit the two when a 64-bit program is found that imports them. *2026-10-31.*

*Reconsidered:* the two activation-context calls are written at both widths
(`kernel32/actctx.js`) and are in a 64-bit process's ntdll; the first three stay out, and
`library-layout.itest.js` names every export that does. *2026-12-23.*

**A73. The processor is a family 15 of our own name, with nothing virtual about it.** CPUID
answers what the engine executes, as a processor of the one class that has exactly that set:
Intel family 15, model 6, stepping 5 (the Pentium 4 and Pentium D of 65 nm), with x87, MMX, SSE,
SSE2, SSE3, CMPXCHG16B, CLFLUSH, and in the extended leaves long mode, execute-disable and
LAHF/SAHF in 64-bit mode; its caches are that class's (a 16 KiB level 1 data cache, a 2 MiB level
2). The brand string is `Bottlify Virtual CPU @ 3.00GHz`, the rate the time-stamp counter counts,
as a virtual machine that does not pass its host's processor through names its own. No
hypervisor bit and no hypervisor leaves: copy protection of the programs' time refuses to run
where it finds one. Before this the table was another engine's (family 6 model 7, a Pentium III
signature claiming SSE2, SSE3, POPCNT and RDRAND, a VMware hypervisor, and a highest extended
leaf of 5, so no brand and no long mode): a program named the machine by its signature. POPCNT
and RDRAND still execute; they are not announced, since no processor of the class had them. When
the engine executes SSSE3 and SSE4, the class moves with it. *2026-10-31.*
The engine now executes SSSE3, SSE4.1 and SSE4.2, and the class moved with it: Intel family 6,
model 0x1A, stepping 5 (Nehalem, the first Core i7), the line with SSSE3, SSE4.1, SSE4.2 and POPCNT
and without AVX or MOVBE, its caches that class's (32 KiB level 1 data and instruction caches, a
256 KiB level 2, an 8 MiB inclusive level 3, each processor its own), leaf 2 sending a program to
leaf 4. The brand string stays. MOVBE and RDRAND execute and are not announced. *2026-11-05.*

**A74. A Direct3D 10 dynamic buffer's bytes are undefined after a WRITE_DISCARD map.** The
documentation says so, and a driver hands out renamed memory that holds whatever it held. The
guest's map (`seam/d3d10-inguest.js`, `BufferMap`) may move the buffer onto another of its
storages in guest memory, which holds what it held the last time the buffer was on it. The
pages the program writes travel whole from that storage, and the rest of the GPU copy is what it
was, as a DISCARD's rename carries it. A program that writes part of a buffer after a DISCARD and draws
from the rest reads what Windows would give it: something, not what it wrote before. A buffer is
given another storage only where the engine watches the program's writes, so an unmap sends the
pages written and not the storage. *2026-10-31.*

**A75. A geometry, hull or domain shader is made, and a draw with one bound is skipped.** WebGPU
has none of those stages and none is emulated. Hardware of the levels Direct3D 10 and 11 run at
always has them, so a program checks nothing before relying on them: refusing the create
(`E_NOTIMPL`, as Direct3D 10 here did until now) leaves it holding a null shader it goes on to
bind and release -- Wine's d3d10core and d3d11 tests crash there, hiding every check after. A
draw through the missing stage would put the program's points and triangles where the stage
expands, culls or routes them, so it is not drawn at all; the renderer counts it
(`skipped.stage`) and says so once. A geometry shader with stream output is made in the same
way, its declaration checked as Windows checks it; one made of a vertex shader's bytecode, which
only streams out, is no stage, so its draws are drawn. *2026-10-31.* Hull and domain shaders
are drawn since 2026-11-05 (the tessellator as compute, `d3d10/tessellation.js`), and geometry
shaders and stream output since the same day (`d3d10/geometry.js`): this no longer holds for any
stage.

**A76. IDirect3DDevice7 keeps the earlier interfaces' texture filter, address and border render
states and does not apply them.** D3DRENDERSTATE_TEXTUREMAG, TEXTUREMIN, TEXTUREADDRESS,
TEXTUREADDRESSU and V, and BORDERCOLOR are what Direct3D 3 to 5 set a texture's sampling by; a
seventh-generation device takes the texture stage states for it. Set on that device, they are
stored and read back, and draws go by the stage states. Wine applies them there as well; no
Windows test of either answer was found. Since the call is accepted and not acted on, it is said
as a divergence. Revisit if a Direct3D 7 program is found that samples by them. *2026-11-02.*

**A77. A draw is not refused for a state the pipeline cannot express; it is drawn as near as it
can be, or not drawn, and either is said.** A program is told D3D_OK whatever the device then
does, as a driver tells it. What is accepted and not done in full -- cylindrical wrapping, a
texture transform of three or four coordinates, a sphere map -- is a divergence, a warning said
once. What does not happen at all -- a draw, a frame, an upload, a resolve, an object the GPU
refused -- is a loss, an error said the first time and every 256th with its count, kept in
`report()` (`divergence(api, detail, 'loss')`). Nothing of either kind goes only into a
counter. *2026-11-02.*

**A78. A Direct3D 9 event query is done as soon as it is asked.** D3DQUERYTYPE_EVENT answers TRUE
to the first GetData after its Issue(END), where Windows answers S_FALSE until the GPU has caught
up. A program polls one to keep from running ahead of the GPU, and a present here already holds
it to Direct3D's maximum frame latency (`webgpu/internal/latency.js`): a second wait on the GPU
would cost a frame of round trip to the graphics worker for nothing the program can see. A program
that reads a result back after the event (a lock of a render target) waits on that read itself.
Revisit if a program is found that times its work by how long an event stays pending.
*2026-11-02.*

**A79. Every access to the first 64 KiB faults, as on Windows; translated reads find it as any
closed page.** Windows maps nothing below 0x10000, so every access there is an access violation,
and programs rely on it: PECompact2's stub stores through NULL to reach the handler it installed,
and the .NET runtime's JIT emits no null test, so a field read through NULL is its
NullReferenceException (3DMark 11's shell catches one when it finds no licence key, and died of an
AccessViolationException while the read found zeros). Translated reads that are not tested
(`checkReads` unset, `emit/memory.js`) wrap into RAM and find zeros there until the run's first
fault on a closed page, the null range's included, and test from then on; testing every read
from the start cost 2.5 % of the stand's 32-bit geometric mean and 6 % of the 64-bit one (up to
30 % on fmath and vcall), so a read translated warm before that first fault still finds zeros:
the gap the todo cases in `cork-host.test.js` name. Until 2026-11-20 the range read as zeros
everywhere, for FMOD's mixer thread, which reads NULL+0x54 before its creator sets the pointer,
and 3DMark2001 SE's getters on a null object. *2026-11-05, reads faulting 2026-11-20.* Under the
frame table ([`mmu.md`](mmu.md)) a read past the RAM no longer wraps into it: its frame is the
null frame with CHECK up, and the read faults; the read folding the wrap allowed went with it.
*2026-12-03.* Flat over one run (`flatSpace`), each read is compared with the null range and
the run's end, so those fault warm or cold, and a page the program closes itself (PAGE_NOACCESS,
PAGE_GUARD) has every read tested from that call on. The gap left is memory never reserved, not
committed or given back: the first read of the run to reach some, if already translated, finds
zeros or the old bytes, and once an interpreted one has faulted there every read is tested.
A read off `esp` is compared with nothing, as a push or a store through it is not (A285): `esp`
itself is held to its thread's stack where it is moved, so led into the null range or past the
run's end the process stops as by the table (until 2026-12-24 the null range read as zeros). A page of
the stack below its guard page, not given yet, reads as zero by the table, flat and interpreted
alike, where Windows raises an access violation. `closed-reads.itest.js` holds each case by the
table, flat and interpreted. *2026-12-23, 2026-12-24.*

**A80. Temporary: D3D11CreateDevice refuses D3D11_CREATE_DEVICE_VIDEO_SUPPORT with
DXGI_ERROR_UNSUPPORTED.** A game that plays its videos through Media Foundation or D3D11 video
decoding asks for this flag, so this stands only until an ID3D11VideoDevice over the engine's own
decoder exists. Windows makes a hardware device with video support, and that device answers ID3D11VideoDevice with
the decoder profiles of the GPU. Nothing here decodes video on the GPU; a device made with the flag
and no ID3D11VideoDevice behind it is a promise a program calls through (Wine's d3d11
test_video_support called a method of the null interface and the test process died). Windows
answers DXGI_ERROR_UNSUPPORTED itself for drivers without video support (reference, null, WARP
when named), and Media Foundation and the players built on it fall back to decoding on the
processor then. The one check that expects a hardware device with the flag fails, on purpose,
until then; so does the one that expects every context to answer ID3D11VideoContext, which no
context here does for the same reason. *2026-11-05.*

**A81. A device asked for with the debug layer is refused with
DXGI_ERROR_SDK_COMPONENT_MISSING.** D3D10_CREATE_DEVICE_DEBUG and D3D11_CREATE_DEVICE_DEBUG
load the SDK layers, which Windows has only with its Graphics Tools installed, and a program
asking for them on an end user's Windows gets this answer and makes its device without the flag.
Nothing here validates calls as the layer does or keeps its ID3D11InfoQueue of messages (what a
program did wrong is said in the journal instead, as a divergence), and a device made with the
flag and without the interfaces the layer adds would be one a program could not tell from a
broken one. *2026-11-05.*

**A82. Temporary: a swap chain for composition is refused with DXGI_ERROR_UNSUPPORTED, and one
for a core window with DXGI_ERROR_INVALID_CALL.** IDXGIFactory2::CreateSwapChainForComposition
makes a swap chain that DirectComposition places into a window's visual tree, which nothing here
has yet; a desktop program has no CoreWindow, and Windows answers it so too. A program that
draws through composition (a launcher, a browser engine inside a game) is told its swap chain
cannot be made and falls back to a window's, or says so; the refusal is said in the journal. It
stands until DirectComposition's visuals are drawn into the window's surface. *2026-11-06.*

**A83. Temporary: R10G10B10_XR_BIAS_A2_UNORM is kept as R10G10B10A2_UNORM, without its
bias.** Feature level 11 requires the extended-range format as a swap chain format, and a
program may make its back buffer in it. Its colour channels are 10-bit values with a bias:
a stored n means (n - 384) / 510, so 0..1 sits in the middle of the range and values past it
can be shown on a display that takes them. Here its bits are those of R10G10B10A2_UNORM: a
value v is stored as v * 1023, not v * 510 + 384, so 0..1 is drawn and shown as it is, values
outside it are clamped, and the bits a copy or a map reads are not Windows'. Each device says
so once in the journal when such a texture or buffer is made. It stands until a texture of the
format reads and writes through the bias (an affine step at sampling and at the output) and the
presenter decodes it.
*2026-11-06.*

**A84. Temporary: a draw or dispatch whose stage binds more shader resources than the GPU device
lets WebGPU bind is not made, and the loss is said.** Direct3D 11 promises 128 shader resource
views a stage; WebGPU binds as many sampled textures and storage buffers a stage as the adapter
allows, which is asked for at its most (`webgpu/features.js`) and is far fewer on some (16
textures and 10 buffers a stage on SwiftShader). A typed or raw buffer view is a storage buffer
here, so it counts against the second. The pipeline past the limit cannot be made; the draw is
skipped and said as a loss in the journal, and the program goes on (test_high_resource_count
binds 50 of each). It stands until buffer views past the limit are packed into one binding and
textures past it are bound through WebGPU's binding arrays where a browser has them.
*2026-11-06.*

**A85. Temporary: Direct3D 8 and 9 make a multisampled target with one sample a pixel.**
CheckDeviceMultiSampleType answers D3DERR_NOTAVAILABLE for every type but none, so a program
that asks first renders single-sampled as it chose to. One that asks a create for samples
anyway (CreateRenderTarget, CreateDepthStencilSurface, their Ex forms, present parameters)
is not refused, as Windows refuses a type its caps deny (Wine's test_invalid_multisample):
every card a program of the era meets draws multisampled, and a program that never asked
would stop at a refusal no real machine gave it. The target is drawn and read with one
sample, and the journal says so once. It stands until targets are drawn multisampled and resolved where a
program reads or presents them. *2026-11-06.*

**A86. Temporary: a Direct3D 9 device made for software vertex processing has 2048 vertex shader
constants in Rust, and the 256 of a hardware one in JavaScript.** Windows gives a software or mixed device 8192 float
constants (2048 integer and boolean ones), so a program may set registers past 255 and run
a shader that reads them (Wine's test_vertex_shader_constant and test_shader_constant_apply
on such devices). In JavaScript they live where the guest's command routines and the GPU's
uniform block keep them, 256 a device: a set past the last is D3DERR_INVALIDCALL and a shader
naming such a register is refused, both said in the journal. In Rust those past 255 are a block of
their own, shared by draws until one is written and read as far as the program ever wrote; in
hardware, of a mixed device too, a read of one is zero, which the shader answers. So a program may
take another way in one than in the other, as The Sims 2 does, which sets them. A program that skins on the CPU
with a large bone palette is the one that meets it. It stands until a software device's
constant file is 8192 registers wide on both sides and the translated shader indexes it.
*2026-11-06, 2027-01-01.*

**A87. A full-screen Direct3D 8 or 9 device restores its minimised device window when the
application regains the activation.** On Windows the runtime minimises the device window when
the application loses the activation and, regaining it, only sets the window's size (Wine's
test_wndproc reactivate sequences); the window comes back because the person clicked its
taskbar button, which restores it. There is no taskbar here, and the application regains the
activation only by its own calls, so the runtime restores the window itself (SW_RESTORE) where
the window is minimised, and otherwise sets its size as Windows does. What that makes on the
focus window goes to the default procedure, as the runtime's own changes do on Windows, so a
program hears the same messages. *2026-11-06.*

**A88. Temporary: bytes a program writes outside the range it locked in a static Direct3D 8 or 9
buffer of the default or system pool reach the GPU only with a later lock that covers them.**
On Windows such a buffer's lock hands out the memory the GPU reads, so a program that locks four
bytes and writes the whole buffer draws all of it (Wine's d3d9 test_map_partial_range); a
managed buffer, copied from the locked range, does not. Here an unlock sends the range it
locked, as for a managed buffer, and a dynamic buffer's draws read what they reach out of guest
memory. Doing that for static buffers too would put a write watch or a comparison of the whole
buffer on every unlock or draw of buffers that are drawn thousands of times a frame and written
almost never; a program that writes past its lock is relying on undefined behaviour. It stands
until static buffers carry the write watch dynamic ones do and a measurement shows the draws do
not pay for it. *2026-11-06.*

**A89. A cube texture is filtered across its faces' edges.** Direct3D 9 hardware picks one face
for a direction and filters inside it, clamped at its edge; WebGPU defines cube sampling as
seamless, so a linear sample at an edge or a corner blends the texels of the faces that meet
there (Wine's d3d9 test_cube_wrap samples the corner (1, 1, 1) and reads the +X face's texel
alone, where here a third of each of three faces comes back). Reproducing the face-bound filter
would mean sampling every cube as a six-layer array with the face, the coordinates and the
four taps worked out in the shader, on every draw that reads a cube; the seamless result differs
only within a texel of an edge, where it is the smoother one. *2026-11-06.*

**A90. Temporary: Direct3D 9's DEPTHBIAS is made as WebGPU's depth bias, a count of the depth
format's smallest steps, counted as 2^-24 for a 24-bit format.** WebGPU keeps depth24plus as a
24-bit integer on some GPUs and as a 32-bit float on others (SwiftShader, Vulkan on AMD), where
the step is a power of two by the polygon's largest depth: from 0.5 to 1 it is 2^-24 as counted,
and a polygon that reaches 1.0 gets twice the bias asked for (Wine's d3d9 test_depthbias draws
a quad from depth 0 to 1). The bias a program puts on a decal over a wall, at depths below 1, is
the one asked for. In Rust it is exact where the device clamps a bias and the program gives no
slope, and a bias of less than a step is one step; its shader does not add it, since one that
writes depth has the GPU test depth after it. It stands until the constant part of the bias is added in the vertex stage,
in depth units, whatever the format. *2026-11-06, 2027-01-01.*

**A91. The screen a program is told it has is the resolution of the Direct3D device it shows.**
The page is one window: a full-screen device's mode is the screen from its creation or reset, and a
windowed device's back buffer is the screen from its first frame, so a cursor the program normalises
by the screen stays under the pointer and its windows fit what is drawn. The display's own size,
the registry mode, stays the launch's, and leaving full screen goes back to it. On Windows a
windowed device leaves the desktop alone: Wine's d3d9ex test_reset and test_reset_ex, which read
the screen after windowed 640x480 devices have presented and again after a full-screen device is
reset to a window, see 640 and then the registry's 1024 where Windows shows the same size twice.
*2026-11-06.*

**A92. A full-screen Direct3D 9 device's window the program resizes stays the size it was given.**
Windows puts such a window back to the mode's size once, after the messages of the first resize
are processed, and leaves the second resize alone (Wine's d3d9 test_window_position, which Wine
marks todo too). What sets off that one restore is not documented and is seen only by a program
that resizes its own full-screen window; a Reset puts the window back to the mode's size, as on
Windows. *2026-11-06.*

**A93. Temporary: IDirect3DDevice3::ComputeSphereVisibility measures each side by the sphere's
distance to its plane, a touch counting as crossing.** Windows answers two of the spheres in
Wine's ddraw4 test_compute_sphere_visibility otherwise (Wine marks both todo): a sphere of radius
0.04 at depth 0.05 under a projection scaling by ten crosses all six sides, and one of radius 0.25
at (-1, -1, 0.5) under identity crosses near and far as well as left and bottom, half its radius
from them. No one scale of the radius or the distance gives those answers and the test's others
together, so the rule behind them is not known; a program that culls by the answer draws, at
most, an object Windows would have culled. It stands until the rule is found. *2026-11-06.*

**A94. A surface taken out of a flip chain gives no reference to the surface after it.** On
Windows, `DeleteAttachedSurface` of a buffer in a flip chain leaves the surface that followed it
with one reference more than before, which nothing gives back: Wine's ddraw1 test_flip (the
front buffer, after a back buffer is taken from behind another) and test_surface_attachment (the
first back buffer, after the second is taken from the front) expect it, Wine itself marks both
todo, and the test's own comment calls it a DirectDraw bug. Reproducing it would keep that
surface, its memory and its GPU copy alive to the end of the process; a program that counts on it
can only be one that releases a surface once more than it holds it, which here frees the surface
early instead. *2026-11-06.*

**A95. An indexed draw of nothing from a vertex buffer succeeds every time.** Wine's ddraw7
test_draw_primitive finds Windows answering E_FAIL to the first `DrawIndexedPrimitiveVB` of no
indices from a buffer, and D3D_OK to the same call made again at once (Wine marks it todo). What
makes the first one fail is not known: the buffer, the device and the arguments are the same both
times. A draw of nothing draws nothing, and every other draw of nothing in the same test
succeeds, so here it succeeds too. *2026-11-06.*

**A96. A GLSL 1.40 shader keeps what 1.30 deprecated.** The 1.40 specification removes the
deprecated features (built-in matrices and lights, `attribute`, `varying`, `gl_FragColor`) unless
GL_ARB_compatibility is supported, and every desktop driver of the era supports it, so a 1.40
shader written against one uses them. Here 1.40 compiles as compatibility; from 1.50 on, the
`#version` line's profile decides, core by default as the specification says. *2026-11-06.*

**A97. A GLSL 1.10 shader may use the non-square matrix types.** They came with 1.20; the
front end accepted them in 1.10 before 1.30 and later were added, and a program that relies on
it compiled here then. Nothing else of 1.20 is taken into 1.10. *2026-11-06.*

**A98. A context drawing into a bitmap of another depth writes nothing past the bitmap's bits.**
A context made on a memory DC draws on the processor into the bitmap selected there, as Windows'
generic renderer does. Given a bitmap whose depth is not the pixel format's, Windows writes the
format's rows over it and past its end; here the rows are converted to the bitmap's depth and
nothing beyond its bits is written. *2026-11-06.*

**A99. A DC from D3DKMTCreateDCFromMemory is read from the context's own buffer.** Windows reads
the memory the DC was made over live, so a GL context on it sees bytes written there afterwards
(Wine's test_d3dkmt_rendering expects 0xa5a5a5 and marks it todo); here what the context drew
is read back from its buffer. *2026-11-06.*

**A100. Framebuffer objects are shared between contexts wglShareLists joins.** GL 3.0 core keeps
framebuffer objects per context; GL_EXT_framebuffer_object, which predates it, shares them with
the other objects, and Windows drivers share both kinds, as they do renderbuffers, samplers, ARB
programs and syncs (Wine's test_sharelists). Here every one of them is in the share group, and one
deleted while another context has it bound is that one's until it binds another. A core-profile context may need the specification's rule; revisit when they exist.
*2026-11-06.*

**A101. wglChoosePixelFormatARB's best format comes first in the format list's own order.** The
extension leaves "best" to the implementation; the formats are listed accelerated before
generic, and among equals the smaller depth first, and that order is the answer's.
*2026-11-06.*

**A102. An attribute wglChoosePixelFormatARB does not know matches every format.** The
specification says the call fails with ERROR_INVALID_DATA; programs pass attributes of extensions
they found in another driver's string, and refusing them leaves such a program without a format.
The attribute is reported once as a divergence. *2026-11-06.*

**A103. An OpenGL depth or stencil texture is kept with both aspects.** It lives as
`depth24plus-stencil8`, or `depth32float-stencil8` where the device has that feature; a float
depth on a device without it keeps 24 bits. The draw pipelines carry a stencil state, which
WebGPU refuses over a depth-only format. *2026-11-06.*

**A104. glTexImage of a compressed internal format keeps an uncompressed twin.** Section 8.5
allows any format at least as precise as the one asked for; the internal-format query answers the
one asked for, and glGetCompressedTexImage the blocks. *2026-11-06.*

**A105. Temporary: a 16-bit normalised OpenGL texture on a device without
`texture-formats-tier1` lives as half floats,** 11 bits of precision instead of 16. A program
that relies on the full 16 bits (a height map, a depth stored in colour) reads it coarser.
*2026-11-06.*

**A106. A texture WebGPU does not filter is read nearest:** a 32-bit float one on a device
without `float32-filterable`, and a depth one sampled as a value. The dropped filter is reported
once as a divergence. *2026-11-06.*

**A107. Integer client values written into a narrower integer internal format are clamped to its
range.** The specification leaves the result undefined. *2026-11-06.*

**A108. Out-of-range values written into R11F_G11F_B10F follow section 2.3.4.3's rule for the
small floats:** negatives become 0, finite values past the largest become the largest finite
value (65024 for the 11-bit channels, 64512 for the 10-bit one), and +Inf stays infinite.
*2026-11-06.*

**A109. The images OpenGL 3.0 added refuse a border.** A 3D, array or sized-format image with a
border other than 0 is GL_INVALID_VALUE, as the core profile has it; borders came out of use with
the compatibility formats they are still kept for. *2026-11-06.*

**A110. Temporary: a framebuffer attachment this renderer cannot draw into answers
GL_FRAMEBUFFER_UNSUPPORTED:** RGB9_E5, compressed formats and 3D slices. The specification
allows the answer for any combination an implementation cannot draw. Integer formats are drawn
into by GLSL programs; a draw without one into an integer buffer draws nothing and says so.
*2026-11-06.*

**A111. wglGetProcAddress hands out every function implemented, whatever reports it.** A
function of a version past the context's, or of an extension the string does not name, is
obtainable once it is implemented here, as Windows drivers hand out every function they have:
the version and extension strings are the promise a program reads, the pointer is not. Wine's
opengl32 test calls 4.3 and 4.5 framebuffer queries and EXT_direct_state_access forms through
pointers it never checks. A function not implemented is still null. *2026-11-06.*

**A112. A GLSL uniform block declared shared or packed is laid out as std140.** Both leave the
layout to the implementation, which a program reads back through glGetActiveUniformsiv; std140
is one such layout, and the one the block reader already writes. *2026-11-06.*

**A113. Temporary: ten uniform blocks a stage and twenty combined,** below OpenGL 3.1's minimum
of twelve a stage. WebGPU binds twelve uniform buffers a stage and the fixed-function and program
blocks take two of them. A program that uses more blocks fails to link and says why.
*2026-11-06.*

**A114. A uniform block whose binding point holds nothing, or a range past its buffer, reads
zeros** and the draw reports it once as a divergence; the specification leaves the result
undefined. *2026-11-06.*

**A115. Temporary: a shadow lookup with an explicit level or gradients reads the base level, and
a bias is dropped.** WGSL compares depth only at the base level outside an implicit-level lookup
in a fragment stage. *2026-11-06.*

**A116. An integer texture read through texture() loads the nearest texel, clamped, whatever its
filter and wrap modes.** Integer textures are not filterable; GL makes a filtered integer texture
incomplete, while programs that sample one with the default filter expect a value. *2026-11-06.*

**A117. A fragment output narrower than its colour buffer is written as (x, y, 0, 1),** an output
of another type than its buffer's is converted to it, and a buffer no output covers is written
zero; the specification leaves the last two undefined. *2026-11-06.*

**A118. A second-source fragment output (index 1) is written and blended by** where the device
has dual-source blending; where it has not, a draw blending by it is a loss (A185).
GL_MAX_DUAL_SOURCE_DRAW_BUFFERS is 1, as 3.3 requires. *2026-11-07.*

**A119. Temporary: an OpenGL timer query reads the processor's clock.** GL_TIME_ELAPSED is the
nanoseconds of the page's clock between glBeginQuery and glEndQuery as the calls are made, and
GL_TIMESTAMP the clock at glQueryCounter; the device's own timestamps (`timestamp-query`) are not
read. A program timing its passes sees how long it took to issue them, not to draw them.
*2026-11-07.*

**A120. Temporary: wglSetPbufferAttribARB takes only the values a pbuffer already has.** A
render-texture pbuffer's mipmap level or cube face is fixed when it is made; asked to change,
the call fails. Rendering into another level or face of a bound pbuffer texture is the case it
leaves out. *2026-11-07.*

**A121. Temporary: a pbuffer's DC is a memory DC that draws nowhere.** GDI drawing into it is
accepted and not shown through GL, which reads only what a context drew there. Releasing the DC
keeps it alive until the pbuffer is destroyed, as the pbuffer's own DC is not the caller's to
end. *2026-11-07.*

**A122. A pbuffer is at most 8192 by 8192,** WebGPU's least 2D texture size, and every pixel
format but the generic renderer's draws to one. *2026-11-07.*

**A123. A context's commands are replayed on the device when it stops being current or is
deleted;** glFlush and glFinish leave them recorded until a swap or a read needs them. Another
context reading the drawable then sees what was drawn, as the specification promises after a
flush, without a replay at every glFlush a program issues each frame. *2026-11-07.*

**A124. The swap interval belongs to the window,** as Windows drivers keep it, not to the context
that set it; a window starts at 1. *2026-11-07.*

**A125. Every double-buffered pixel format exchanges its buffers on a swap**
(PFD_SWAP_EXCHANGE): after a swap the back buffer holds what the front held. A program that clears
the whole window before anything else cannot tell, and has one picture for both; the second (width
x height x 4 bytes) is made when one first draws over the last picture or reads it. What was there
before the last is not kept until then, so that first time it gets the last. *2026-11-07, the
second picture on demand 2027-01-02.*

**A126. A mapped buffer's pointer is on a 64-byte boundary,** offset by the mapped range's own
offset within one (`address % 64 == offset % 64`), as drivers give, which programs writing it
with aligned SIMD stores rely on. *2026-11-07.*

**A127. An OpenGL cube map is always filtered across its faces' edges,** as
GL_TEXTURE_CUBE_MAP_SEAMLESS asks: WebGPU's cube sampling knows no other way. A program that
leaves the switch off, as its default is, gets the seamless filtering every driver of a 3.2
card gives anyway. *2026-11-07.*

**A128. Temporary: transform feedback's buffer binding points belong to the context,** not to each
transform feedback object as OpenGL 4.0 has it: binding another object keeps the buffers bound.
A program that keeps one object a stream and switches between them mid-frame captures into the
buffers it bound last. *2026-11-07.*

**A129. Temporary: what transform feedback writes stays on the device.** A buffer it captured
into draws as captured, and a read of it on the processor (glGetBufferSubData, a map) answers
the bytes the program last gave it, said as a loss each time. *2026-11-07.*

**A130. A geometry shader that writes gl_Layer, drawing into a layered framebuffer, has its draw
recorded once for each layer,** into that face or array layer, keeping the primitives sent to it
as A140 does for viewports (the two together are a draw for each pair); the layers are the fewest
any layered attachment has. Into a framebuffer that is not layered gl_Layer is not read. A clear
of a layered framebuffer is recorded once a layer. A 3D texture attached whole stays
GL_FRAMEBUFFER_UNSUPPORTED, as its slices are. *2026-11-07.*

**A131. The last vertex provokes by turning the primitive round,** not by a pass of its own: a
draw with a flat value under GL_LAST_VERTEX_CONVENTION lists each primitive from its last
vertex, its winding kept, and a quad splits on the diagonal to its fourth vertex, which provokes
it under either convention as table 13.2 has it. A polygon keeps its first. *2026-11-07.*

**A132. GL_RASTERIZER_DISCARD is saved with the enable group,** as every capability glEnable
takes is in this renderer's attribute tables; the 4.6 compatibility table names it in no group.
*2026-11-07.*

**A133. Temporary: the named calls (4.5) and the 4.2 to 4.5 texture image calls run when they
are reached, even while a display list is compiled.** A named framebuffer call made through a
bound form a list records (glDrawBuffer(s), glReadBuffer, the clears) says so when a list is
open. A compatibility-profile program that compiles them into lists gets them made once, at
compile time. *2026-11-07.*

**A134. glCopyImageSubData asks completeness only past the base level,** as Mesa reads section
18.3.3, which asks it of the whole texture: a program that copies out of a texture whose chain
it has not finished copies what the levels hold. *2026-11-07.*

**A135. Temporary: glCreateTextures refuses the targets with no texture kind here** (rectangle,
buffer, cube map array, multisample) with GL_INVALID_ENUM, and says so. *2026-11-07.*

**A136. glInvalidateNamedFramebufferData and SubData drop nothing:** the contents stay as they
were, which is what a program may find after an invalidation anyway; the checks are made.
*2026-11-07.*

**A137. glNamedFramebufferTexture of a whole cube map or array attaches it layered** (A130): a
draw reaches the first face or layer unless a geometry shader chooses another. *2026-11-07.*

**A138. glClearTexImage reads its one pixel as it lies in the program's memory,** with no
unpack state and no unpack buffer, as glClearBufferData does by section 6.3.2. *2026-11-07.*

**A139. Temporary: an image copy the device cannot make, of pixels only the device holds, is a
loss** (a level drawn on the device copied as blocks into texels, a renderbuffer on the
processor path): said each time, the destination left as it was. *2026-11-07.*

**A140. A geometry shader that writes gl_ViewportIndex has its draw recorded once for each of
the sixteen viewports,** through that viewport's rectangle, depth range and scissor, and each
keeps the primitives sent to it: a vertex whose index is another's is put on one point outside
the clip volume. The index is read at every vertex (GL_VIEWPORT_INDEX_PROVOKING_VERTEX is
GL_UNDEFINED_VERTEX), and one past the last viewport draws nowhere. WebGPU has one viewport a
draw; the cost is fifteen draws of nothing, on the GPU. Every other draw goes through the first
viewport. *2026-11-07.*

**A141. Temporary: a 64-bit attribute (glVertexAttribLFormat) is read at single precision,** as
a double array of glVertexAttribPointer already is: no shader here takes a double input. It is
said once. *2026-11-07.*

**A142. A binding point's stride of zero reaches the device as a per-instance slot one element
wide,** read at element zero by every instance: the pixels of a stride of zero, through the
gather path every other per-instance array takes. *2026-11-07.*

**A143. Temporary: after a binding call, GL_VERTEX_ATTRIB_ARRAY_POINTER answers where the
attribute reads** (the point's offset and the relative offset), not the last
glVertexAttribPointer's argument. *2026-11-07.*

**A150. Temporary: a multisample texture is kept with one sample a texel,** as every framebuffer
here is drawn single-sampled (A85 for Direct3D): a fetch of any sample reads that texel, sample
positions answer the pixel's centre, and a sample mask without its first bit is said and still
draws. *2026-11-07.*

**A151. Temporary: a buffer texture is a 2D texture 8192 texels a row,** rebuilt from the
buffer's bytes when they change: textureSize is exact up to 8192 texels and counts whole rows
past them, and what transform feedback wrote on the device is not seen (A129). *2026-11-07.*

**A153. GL_MAX_RECTANGLE_TEXTURE_SIZE is GL_MAX_TEXTURE_SIZE (2048), and
GL_TEXTURE_BUFFER_OFFSET_ALIGNMENT is 4:** nothing here needs a coarser boundary. *2026-11-07.*

**A154. glTexBuffer and glTexBufferRange run when they are reached, a list open or not,** as the
buffer object calls do. *2026-11-07.*

**A170. Every GLSL version from 1.10 to 4.60 is taken;** a feature the WGSL emitter does not
write fails the program's link with its reason rather than the shader's compile, so a shader of
the version compiles as the specification's grammar and rules say. *2026-11-07.*

**A171. Temporary: the compute limits are WebGPU's defaults,** below GL's minimums: 256
invocations a work group against 1024, 256 by 256 by 64 against 1024 by 1024 by 64, and 16 KiB of
shared memory against 32 KiB. *2026-11-07.*

**A172. The vertex, tessellation and geometry stages have no storage blocks, atomic counters or
images:** their GL_MAX_* answer 0, which the specification allows; WebGPU writes no storage from a
vertex stage. *2026-11-07.*

**A173. Temporary: a stage has at most 4 image uniforms** (WebGPU's storage textures) against
GL's 8, **storage buffer offsets are multiples of 256**, a counter range off 256 being a loss
though glBindBufferRange takes word offsets as GL does, and **a stage binds 8 storage blocks and
counter buffers together.** *2026-11-07.*

**A174. imageAtomic* is refused, a loss at the dispatch or draw:** WGSL has no atomics on
textures. The image formats WebGPU cannot store to (rg16f, r11f_g11f_b10f, the 16-bit normalised
ones and others) are taken by glBindImageTexture and refused where a shader uses them. *2026-11-07.*

**A175. Shared and packed storage blocks are laid out as std140;** a block an atomic function
touches is atomic words throughout; signed min and max on block words and every atomicCompSwap
are compare-and-swap loops; memoryBarrier*() outside a compute shader emits nothing, an
invocation's own accesses being in its order already. *2026-11-07.*

**A176. textureQueryLod is worked out from the coordinates' derivatives** (the specification's
lambda over the base level's size, a cube map's on its major axis' face), x clamped to the
texture's levels: WGSL has no query of the level the device takes, and the sampler's minimum and
maximum level and its filter are not weighed. *2026-11-07.*

**A177. interpolateAtCentroid and interpolateAtSample answer the input at the pixel's centre,
interpolateAtOffset the input moved along its derivatives:** every target here is drawn with one
sample a pixel (A85, A150), so its centroid and its samples are its centre; WGSL has no
interpolation at an offset, and a linear step along dFdx and dFdy is exact for an input linear in
window space and close for a perspective one. *2026-11-07.*

**A178. Temporary: a double is carried as an f32** (WGSL has no 64-bit float): its arithmetic,
its uniforms (glUniform*d keep what an f32 holds, and glGetUniformdv answers it), its vertex
inputs (glVertexAttribLPointer, said once), and its varyings are single precision. A double in a
uniform or storage block keeps its eight bytes and layout: it is read into the f32 rounded to
nearest, and written back as the double that f32 is; packDouble2x32 and unpackDouble2x32 go
through the same conversion. A dvec3 or dvec4 input takes its two locations. *2026-11-07.*

**A179. Temporary: an array of subroutine uniforms is refused** where a call indexes it (a
syntax error at the call): a subroutine uniform is one function's name. A draw is made with the
program's module written for the functions the program chose (glUniformSubroutinesuiv), each
choice its own module. *2026-11-07.*

**A180. Temporary: gl_CullDistance culls nothing,** said once a draw: WebGPU clips a primitive by
distances (clip_distances) and has no culling by them, which GL makes of the whole primitive when
one distance is negative at every vertex. gl_HelperInvocation is false: a helper invocation runs
no store here, so a shader that steers its writes by it does the same. *2026-11-07.*

**A181. Temporary: some limits answer below OpenGL 4.6's minimums,** the version being reported
because every entry point of it is here: textures 8192 texels a side (16384 asked), 3D textures
2048 a side and 256 layers (2048 asked), which are WebGPU's defaults every adapter gives; 16
texture units for every stage and for all of them together (80 asked together), each sampler
of a program being bound for every stage and WebGPU giving a stage 16 sampled textures and 16
samplers; 4 draw buffers and colour attachments (8 asked; WebGPU's 32 bytes of colour a sample
do not hold eight wide targets), 32 varying components; with A171 and A173 for compute and
images. A program that sizes itself by the queries works; one that takes the minimums for
granted is refused at the call that goes past them. *2026-11-07.*

**A182. Temporary: a geometry shader's vertex streams past 0 are emitted nowhere,** which is what
GL makes of them without transform feedback (stream 0 alone is rasterised); a program that
captures while its geometry shader emits to another stream does not link, and the primitive
queries of those streams count nothing. *2026-11-07.*

**A183. Every context reports the same extensions, whatever version and profile it was asked
for:** a 2.1 context names GL_ARB_compute_shader, a core 4.6 context GL_ARB_window_pos, as a
Windows driver's compatibility contexts do. An extension is reported when every command it
defines answers here and what it adds works; one that 4.x made core is reported with that
version's decisions (A178 for GL_ARB_gpu_shader_fp64, A180 for GL_ARB_cull_distance, A182 and
A195 for GL_ARB_transform_feedback3's streams), and a shader of an earlier version that enables
it compiles what the version has of it (`glsl-versions.js`). *2026-11-07.*

**A184. An extension's own spelling of a later version's GLSL name is that name:**
textureQueryLOD (GL_ARB_texture_query_lod) is 4.00's textureQueryLod, anyInvocationARB and its
kin (GL_ARB_shader_group_vote) 4.60's votes, gl_BaseVertexARB, gl_BaseInstanceARB and
gl_DrawIDARB (GL_ARB_shader_draw_parameters) 4.60's variables, as gl_InstanceIDARB is
gl_InstanceID. The extensions' wording differs from the versions' in places (the vote
functions' result where invocations are inactive); the version's behaviour is the one run.
*2026-11-07.*

**A185. Dual-source blending (3.3, GL_ARB_blend_func_extended) needs the device's
dual-source-blending;** without it, with more than one draw buffer (GL_MAX_DUAL_SOURCE_DRAW_BUFFERS
is 1), or without a GLSL fragment shader to give a second output, a draw blending by GL_SRC1_* is
a loss, said. The factors are taken by glBlendFunc* whatever the device, as the specification
has them, so the refusal is at the draw. *2026-11-07.*

**A186. Temporary: GL_CLAMP_TO_BORDER clamps to the edge,** said when such a texture is
sampled: WebGPU has no border address mode, so outside the texture its edge's texels are read
where GL reads the border colour (a shadow map whose border marks "lit" is the visible case).
Emulating it is a coordinate test in every shader that samples the texture. *2026-11-07.*

**A190. A geometry shader after tessellation runs over the most the tessellator may make:** the
evaluation shader as a compute pass over every index the tessellator's room holds and the
geometry shader's passes over as many primitives, both reading how many indices it wrote from
its arguments on the GPU, an invocation past them making nothing (Direct3D 11's way, whose
passes these are). The work is sized by the room, not by what was made. *2026-11-07.*

**A191. Temporary: transform feedback of tessellated output without a geometry shader is refused,
as a loss:** the evaluation shader is the draw's vertex stage there, and no pass keeps what it
makes. Through a geometry shader it is captured (A190). *2026-11-07.*

**A192. Default tessellation levels are kept as glPatchParameterfv gives them;** clamping and
rounding by the spacing happen in the tessellator when a draw reads them, so a query answers what
was set. *2026-11-07.*

**A193. GL_ARB_tessellation_shader is reported,** a shader of 1.50 to 3.30 enabling it compiling
both stages, `patch`, barrier() and the tessellation constants as 4.00 has them; what tessellation
draws is A190 to A192's. *2026-11-07.*

**A194. Patches reaching the immediate drawing path are a loss:** that path has no tessellator.

**A200. Temporary: pixel transfer reaches colour only, at 8 bits a component.** Scale, bias and
GL_MAP_COLOR's maps apply where an image is RGBA bytes: what glDrawPixels and the byte path of a
texture upload unpack, and what glReadPixels reads before it packs it. A luminance image is
expanded to RGBA before its transfer and each channel transferred, rather than the luminance
alone. GL_MAP_STENCIL, the index shift and offset and the depth scale and bias are kept and
answered and change nothing, which setting one says once: nothing here carries indices,
stencil or depth through a transfer. *2026-11-07.*

**A201. The imaging subset is absent:** GL_ARB_imaging is not reported, so its 1.2 getters
(glGetColorTable, glGetConvolutionFilter, glGetSeparableFilter, glGetHistogram, glGetMinmax)
are not obtainable, and 4.5's glGetn forms of them refuse every target with GL_INVALID_ENUM, as
a context without the subset does; glPixelTransfer refuses the subset's names. *2026-11-07.*

**A202. GL_MAX_PIXEL_MAP_TABLE is 256** (the minimum is 32), and GL_MAX_EVAL_ORDER stays at
the minimum, 8. *2026-11-07.*
*2026-11-07.*

**A195. Temporary: a draw of a capture (glDrawTransformFeedback) draws what its first buffer's
last capture wrote,** counted on the device by the buffer's counter as Direct3D's DrawAuto is: a
capture into the same buffer by another object since is the one drawn. Only stream 0 is ever
captured into, so a draw of another stream draws nothing. *2026-11-07.*

**A196. Temporary: a draw of a capture through a geometry shader or tessellation, or captured
again, is a loss,** as their passes are laid out on the processor for a count only the device
has; a line loop of it is drawn without its closing line, and GL_PRIMITIVES_GENERATED does not
count it. Each is said. *2026-11-07.*

**A210. GL_ARB_texture_cube_map_array is reported,** a shader of 1.30 or later enabling it naming
the cube map array samplers and taking every overload of the functions its version has over them.
*2026-11-07.*

**A211. Temporary: a texture view in another format of its original's class reads the
original's texels in the original's format on the device,** said as a loss: WebGPU views a
surface only in the format it was made in. On the processor a view reads and writes its
original's bytes where the original keeps its own format's bits (a legacy RGBA8 level's RGBA
among them); where it keeps another's (a legacy format's RGBA8 in an array) the view holds no
level, said when it is made. *2026-11-07.*

**A212. Temporary: a view gathering a cube map's faces into an array** (a 2D array or cube map
array view of a GL_TEXTURE_CUBE_MAP) **holds no levels and samples as incomplete,** said when it
is made: a cube map's faces are separate images here, which no one level reads. A view of one
face, of all six as a cube, and every view of a 2D array or cube map array's layers read their
original. *2026-11-07.*

**A213. Temporary: GL_ARB_texture_view is not reported** while A211 and A212 stand;
glTextureView is 4.3's, handed out with the version and answering. *2026-11-07.*

**A214. A layer of an array (a cube map array's layer-face among them) attached by
glFramebufferTextureLayer is drawn into as a 2D image;** a whole array or cube map is layered
(A130). A 3D texture's slice is not attached: GL_INVALID_OPERATION, as no draw here reaches one.
*2026-11-07.*

**A215. Temporary: an image kept in a sized format's own bytes and a copy the device makes skip
the pixel transfer** (A200), and say so once while the transfer changes anything: the transfer
runs on 8-bit RGBA, which these never are here. An integer format's image and a compressed one
take no transfer, as the specification says. *2026-11-07.*

**A220. Temporary: a vertex program's inputs (GL_PROGRAM_INPUT) are what glGetActiveAttrib
lists,** the conventional attributes among them with no location, and each by its name with an
array size of 1; gl_VertexID and gl_InstanceID are not listed. The two calls answer one list
(4.6 section 7.3.1.2), and both leave these out alike. *2026-11-07.*

**A221. Temporary: a stage's inputs and outputs declared in an interface block are not listed**
among a program's inputs and outputs; the stage's other variables and the built-ins it reads or
writes are. *2026-11-07.*

**A222. Every member of a shader storage block is an active buffer variable,** used or not, as
every member of a uniform block is an active uniform here, and **an input or output between
stages with no `layout(location)` answers GL_LOCATION -1:** locations between stages are matched
by name here and assigned to none. *2026-11-07.*

**A230. A SPIR-V program's resources answer the names its GLSL was written with,** not the
module's OpName strings and not the empty string: the attribute at location 0 is `_a0`, the
uniform at location 4 `_l4`, the sampler at binding 2 `_t2`, the uniform block at binding 1 `_U1`
and its members `m0`, `m1`, the storage block at binding 0 `_B0`, a fragment output `_f0i0`
(location, index). GL_ARB_gl_spirv leaves name reflection to the implementation; these names
are what the GLSL front end links by, and two stages naming one resource alike is what makes a
binding or a location one resource across them. Between stages a variable is the member `v` of
a block named by its location and component, so A221 leaves it out of the program's lists.
*2026-11-07.*

**A231. Temporary: GL_ARB_gl_spirv is not reported,** while a SPIR-V shader is written back as
GLSL and takes what the GLSL path takes and no more: a program that finds it may prefer its
SPIR-V path, and one that does not keeps its GLSL one, which is drawn right.
`glSpecializeShaderARB` is obtainable, as 4.6's `glSpecializeShader` is (A111), and
GL_SHADER_BINARY_FORMATS lists SPIR-V's format. *2026-11-07.*

**A232. A specialization that fails leaves its shader unspecialized:** glSpecializeShader may be
called on it again, with other constants or another entry point. The extension forbids
specializing a shader specialized already and says nothing of one whose specialization failed.
*2026-11-07.*
**A268. D3DX writes a surface that will not lock through a system-memory copy.** A render
target's surface is not lockable (LockRect's page: a render-target texture is in D3DPOOL_DEFAULT),
and the D3DXLoadSurfaceFrom* pages say nothing of such a destination. Windows' D3DX takes one: it
fills an off-screen plain surface of the same format in D3DPOOL_SYSTEMMEM and has the device copy it
onto the destination with UpdateSurface, which its page allows for exactly that pair (Wine's d3dx9
`lock_surface` and `unlock_surface`, and its surface tests). So does ours, for every
D3DXLoadSurfaceFrom* (`intoSurface` in `d3dx9/texture.js`); answered D3DERR_INVALIDCALL before, and
a managed framework's SetData on a render target threw. A source that will not lock is still
answered as its lock was: D3DX reads one through GetRenderTargetData, which is not done here.
*2026-11-18.*

**A282. A queue track tells its sound taken 80 ms before the audio thread plays it (the audio adapter).**
Windows tells a program its sound was played when its audio engine took it from the buffer, and
what the engine took sits in the engine and the card ahead of the speaker. Here the speaker is the
page's audio thread, which plays on its own clock whatever the engine's thread is doing, and that
thread is held now and then - a busy frame's turn, 38-42 ms at worst measured in a game under a
virtual machine. Told only what the audio thread had read, a program with a short queue went
short there: waveOut's three buffers of 20 ms on every Windows, WASAPI's 20 ms buffer a dozen
blocks a second. So `playedBytes` of every queue track runs `DEVICE_LEAD_MS` (80 ms,
`audio/output/table.js`) ahead of the audio thread, never past what was written and not while the
track is held (a stream before its Start); `played()`, by which films are timed, stays what was
heard. The sound comes that much later than it was written: what comes to an empty track waits
until 80 ms are behind it, or 80 ms from when it came, so a longer sound written at once starts
at once, and so does one at hand whole (PlaySound, a DirectMusic wave). Until 2026-12-22 the first chunk played as it came and the lead was only told: a WASAPI
stream started with the program had a gap 10 ms into its sound, or soon after, in 22 of 48 runs,
one over 15 ms in 7; none in 12 since. A DirectSound voice is read straight from its copy and
keeps its own cursor (its write cursor 30 ms ahead).
*2026-11-20.*

### A0 (ONE2). The bottle is the RAM, and the commit limit is the RAM and the page file

A program is given what `GlobalMemoryStatusEx` tells it: the bottle's RAM (`memorySize`) and the run's page file, and a gift past both is refused as Windows refuses one (`ERROR_COMMITMENT_LIMIT`, 1455; STATUS_COMMITMENT_LIMIT, 0xC000012D in ntdll). The RAM is the hard limit of what is held in memory, the size of the tab; what is asked past it lies on the disk. The run account limits at that commit limit, or at `machineMemory` where it is named. Until 2026-12-25 both limits were the RAM alone while the program was told of a page file twice as large, so it was refused what it had been promised: a program of 260 MiB in a bottle of 256 got nothing, and Doom 3 there had 241 MB as it ended by an access violation. The price: in node 24, 330 MiB read scattered in 256 took 3.9 s for 2.0 in 1 GiB (one run each, other tests beside). With a page file the run's cache keeps a floor of the RAM, a 64th and 4 MiB at most (2026-12-25), counted from the commit limit: Doom 3 at 256 MB has 1.3 to 1.5 MB of translations live, and a program that filled its bottle left no room to keep one. The guest memory's `maximum` is the window the RAM needs: the heap's start, the RAM past it and the engine's ranges, in a power of two (bounding addresses by the RAM alone left the heap, which starts at 192 MiB with the executors' range cut out of it, under 700 MiB of addresses in a 1 GiB bottle). No larger: an iPhone's Safari granted a 2 GiB reservation and then refused a 16 MiB cache segment. Halved where the browser grants less. The commit limit is the RAM and the run's page file (the run's memory's `limit`), the RAM alone where the run has no disk for one; a `machineMemory` past it is that limit, said once as a divergence, as a Windows whose page file the disk cannot hold boots with a smaller one and says so (2026-12-13: an account of 1.25 GiB over a 512 MiB bottle with no disk promised pages nobody had).

A0 clarification, *2026-12-17*: the engine's code span (4 MiB) and process startup span (1 MiB) are reserved address ranges whose blocks are backed as the engine hands them out (`asTaken`), not charged to the RAM whole; charging them whole kept a program that only calls `ExitProcess` from starting in a 32 MiB bottle.

## B. From measured optimisation work

**The vendored full-system emulator is replaced by a user-mode x86 → wasm translator of this
project's own (cork), behind the unchanged `cpu` contract, migrated in a hybrid mode with the
emulator as the fallback tier and the oracle.** Measured on a 2004 OpenGL title on an Apple M4
Pro: 1–3 ns per guest instruction, 10–25× slower than the processor the title was written for,
and 58 of a 92 ms frame in the emulator on a plain view. The cost is structural to an emulator
built to boot an operating system (paging on every access, x87 as a stack in memory, one basic
block per unit, an interpreter for the rest); per-title kernels that hand-replace hot loops buy
one program a frame, not the engine a property. Graphics are on the GPU, so the processor side
is the ceiling for every title; the target is 0.5–1 ns per instruction as an engine property.
Design, scope and milestones were `roadmap/cork-x86-translator.md`, now in git history. *2026-09-20.*

**Translated code tests a page-flag table before every access instead of relying on the
wasm bounds check alone.** The design's §5.1 named the browser's bounds check as the only
check; a wasm trap, though, unwinds the region function and the registers held in its locals
with it, so a precise fault after a trap would need every dirty local written back before
every access: more stores than the test costs. The test is a shift, a byte load and a branch
per access (a second load when the access may span a page); it is also what delivers
self-modifying-code detection (a store into a page holding translated code leaves `stale`
after the instruction), the null page and, later, the memory layer's protections, none of
which the emulator gave a program. It stays measured: the plan's 2.9 reports the share the
check holds on the target title, and elision for a base register already checked in the same
block is the named follow-up if the share is material. *2026-09-20, cork 2.4.*

**A call into the bridge from translated code is the `trap` import called from inside the
region, as the design had it; a region holding x87 registers in its locals takes a `trap`
exit instead.** The exit form came first (the same crossing count on paper, no writeback and
reload machinery, no re-entrancy question), and the synthetic measurement showed why the
design wanted the call: the exit and re-entry through the host's slice loop cost about
0.6 µs per call on top of the bridge's own dispatch, and the import-calling loop ran slower
under hybrid than on the emulator. The call writes the state block back and reads it again
around the handler (the prologue and epilogue halves the region already has), so a
callback's nested slices see a complete block and the region's locals are refreshed after;
the x87 locals live in a per-block permutation those halves do not know, so a region with
x87 in it keeps the exit, which the hybrid host answers through the same handler. *2026-09-20,
cork 4.2, revised.*

**Each translated region is its own wasm module, not one module per batch.** The design's
2.6 put a batch of regions into one module to keep the module count down; the translation
cache (2.8) keeps regions, since a batch is what the sampler happened to gather and is never
the same twice, and a module per region is the record the store can hold and the unit a
page write drops. The cost is the helpers repeated per module (a few kilobytes) and an
instantiation per region rather than per batch, both measured small against the emitting a
hit saves; the module count is bounded by the regions live, which the invalidation already
bounds. *2026-09-20, cork 2.8.*


**B12. The audio pump, the DirectSound/waveOut/MSS buffer reads and the hosted MPEG provider's
decoder callbacks stay on the engine's own thread rather than moving to a second worker, for
now.** A split needs the buffer *writes* copied into a block an audio worker owns (the emulator's
wasm memory isn't shared) and cursors travelling back through an `Atomics`-readable control block:
real work, not a refactor. Measured over 60 000 scheduler turns on a real title's menu: the pump's
self time was 921 ms of a 186 s run, 0.5% of wall, 11 µs a turn; under one percent of the thread
is not what to move first. Build the seam when a measurement says the pump has become material
(many tracks, a resampler on each), not before. *2026-09-12, `30f81135`.*

**A redistributable runtime is ours to reimplement, regardless of who shipped the copy.** The
project's original rule (only Windows system libraries are reimplemented, everything a game ships
is run as real x86) is exactly right for a program's own code, but a profile of one title at its
menu found 27.3% of the machine in a bundled MP3 decoder and 10.1% in its archive library, against
0.2% in this engine's own thunks: a third of the machine decoding audio that then arrives at 60% of
real time, heard as a broken stream, unfixable anywhere in the sound path because the path measured
clean at every stage. **The decision:** a library is ours to reimplement when it is a
redistributable runtime with a stable published API, whoever's copy it is: a middleware sound
engine, a video codec, an archive library shipped in hundreds of titles is the same class of act as
reimplementing DirectSound, and helps every title on that path (rule 4's own test). Safe because a
decoder is a pure function (bytes in, samples/frames out, no state of the program's own) and the
`media` layer already crossed this line for cinematics. What stays off-limits: the program's own
code, and anything chosen by which title shipped it. A substituted runtime reports its divergence
like any other, and is picked for what the target titles actually need. *2026-09-11, `d4fe29ac`.*

**Uniform blocks live in one ring buffer, bound at a dynamic offset, rather than one buffer per
draw.** Measured before: ~140 bind groups created per frame on a title's menu, none reused over
100,000 draws, because a bind group is keyed on the buffers it names and every draw had its own.
After: 71 groups created in total against 890,000 reuses: the cache now lives for the backend's
life, not one pass. The ring wraps rather than growing; a write is ordered after every prior
submit, so a wrap can only overwrite a finished frame's blocks. *2026-09-11, `dae4d203`.*

**One hardware sampler serves every draw (linear, repeating); the Direct3D sampler state (address
modes, filtering, mip mode) is carried in the uniform block and applied in the shader.** Traced on
this project's own development adapter (Parallels' WDDM device through Dawn's D3D12 backend): a
title's main-menu sky alternated between its cloud texture and a flat wash of its corner texel for
seconds, and across dozens of controlled probes the sampler a draw *binds* on this device was
provably not the sampler it *samples with*, switching every 51 frames regardless of frame rate, in
no arrangement of bind groups. Address modes fold/hold the coordinate inside the outermost texel
centres so the one repeating sampler can't blend across an edge; point filtering snaps to texel
centres; mip level is chosen explicitly from derivatives taken beforehand. Costs a few operations
per sample and three words in the block; doesn't cover anisotropy or border colour, neither seen
in use by the target titles. *2026-09-11, `dae4d203`.*

**A sound middleware's bundled MPEG (Layer 3) decoder is hosted as the ASI provider it loads by
convention, decoding through WebCodecs, rather than run as emulated x86.** The redistributable
scans a directory for `*.asi` files and calls the registered provider directly; run as guest code
it took a fifth of the machine's retired instructions and delivered music in bursts. Three things
learned only from the running middleware: the open-time size argument is its own 4 KiB read
buffer (not the stream length); every read continues from the last stop, since a read naming an
offset outside the held window was measured copying a negative count; a seek serves fresh from the
named byte, dropping whatever was already held. Measured over 60s at the main menu: starved audio
frames 0 vs 9091 (189 ms of invented silence) and engine frames 2007 vs 1232, with the shipped
decoder gone from the guest's instruction share. *2026-09-11, `6717fb63`.*

**The guest's clock is credited with all real time between two turns (not only slices the guest
ran), and a DirectSound buffer is read out to its write cursor rather than only as far as its play
cursor.** Measured: about a tenth of every block asked for came back empty (a constant crackle)
while the ring never held more than a few hundred frames. The clock omission made a DirectSound
buffer's play cursor fall behind the real device by the loop's own uncredited share; reading only
to the play cursor meant a turn longer than one device block was a click. After both: no starved
block once music started, ring holding 50–100 ms throughout. *2026-09-11, `0d2ad55b`.*

**A zero-timeout wait is its own primitive (it takes what is ready and never queues the thread),
rather than a wait with no time in it.** A stale queue entry from treating a poll as a real wait
handed a later signal to a thread that had moved on to waiting on something else entirely; measured
on a title whose sound-loader thread polled a completion event every loop pass and then waited on
its own quit/data pair: the stale entry woke it with the wrong index, it read that as quit and
exited, and every sound effect after that was requested and never loaded. *2026-09-11, `f54a8136`.*

**A program's registry writes and its own file-based profile travel inside the session (packed
under a name no real path can have), laid onto the mounted volume after the bundle is mounted, not
before.** A title's options and profile name are registry values while its save profile is a file;
carrying only files lost the registry half, and laying session files on *before* the bundle mount
put a fresh writable layer over them, erasing a restored profile before the program's first
instruction (which then cleared the registry value naming the now-missing file). Pinned by an
integration test mounting a bundle over a session. *2026-09-11, `603384a1`.*

**The package carries its own vendored emulator artifacts and ships built minified, without a
source map.** `createApp` finds the module and its binary beside the built package unless a part
is named to override it; the audio worklet ships as its own export since an audio thread loads it
by URL rather than importing it. *2026-09-11, `603384a1`.*

**Every COM interface gets one shared table of stubs, keyed by the method list's identity, with
the object found from the interface pointer the call arrived on, not a table of stub slots per
published object.** A title in a match published 1,216 objects into a table of 16,384 slots and
exhausted it; every later publish was refused as "out of video memory," and the program's own
retry-without-picture behaviour (white textures, remade every frame) ran the guest heap out too.
After: 5,079 objects on 210 stubs, 1,606 slots in use, textures stable near 1,600, heap steady at
168 MB. An object now costs two words (table pointer, state word). *2026-09-11, `17ef05ad`.*

**A picture codec (JPEG) a program ships (`ijl15.dll`) is hosted by its export contract (six
functions over one structure), the same rule as the MPEG provider.** The title's own inner loops
(Huffman, inverse transform, colour planes) cost 5.7% of the guest's time in a match on top of the
title's own code, with each texture arriving mid-fight on the frame's critical path. Two facts
learned from the program's own memory rather than a header: the DIB pointer is the structure's
second word with channel count before colour space on both sides, and rows deliver in the picture's
own order for a positive height (an inverted delivery showed as upside-down atlas tiles). Checked
byte-for-byte against the shipped textures decoded a second way. Measured: the library gone from
the guest's share, 1,877 decodes of a map load costing 1.9 s of host time total. *2026-09-11,
`79276f0a`.*

**A ready thread's turn is chosen by priority the way Windows composes it for a normal-class
process** (base 8, moved by the seven values a normal process may set, `IDLE`→1, `TIME_CRITICAL`→
15; equal-priority threads round-robin as before), **with starvation control (four seconds of
guest time unserved outranks everything; for how long is A305) and no wake boost.** `SetThreadPriority` had
been accepted and silently ignored. Measured: a title's own streaming thread raises itself to
`TIME_CRITICAL` when its sound library comes up; with priority honoured, the burst of stale
(re-played) audio bytes right at the menu's first draws fell from 158–168 KB to 8.5–24 KB per cold
start. No wake boost because the measurement never asked for one: a scheduling rule nobody can
read back from a run is not worth having. *2026-09-12, `06603a5d`.*

**A downloaded bundle block is never fetched again (cached under a bare filename the origin's
file system actually accepts), and a demand miss brings in its whole 2 MiB-aligned window, not
just the missed block.** The cache had been naming its files with a path separator, which the
origin private file system refuses; the refusal was swallowed and it silently fell back to an
in-memory store that nothing survives between starts, and the field reporting this (`backed:
false`) was never read anywhere. After the fix plus the window-on-miss change: a warm second start
issued zero range requests; across four cold starts, requests fell 38% for 60% more bytes fetched,
because misses stopped being served one block at a time. A block-fetch order recorded per bundle
(bounded to 4096 entries) lets the next start's background filler bring in what was actually
demanded last time, first. *2026-09-12, `9683fc51`.*

**The emulator is an optional layer, and `cork` is the default engine.** What was a hard
dependency of the package (the emulator's artifacts in `dist/vendor/`, fetched and packed
whether or not a launch used them) is now selectable: a build with `vendor/prebuilt/` empty and
the `vendor/v86` submodule absent builds, tests and runs the library's demos under `cork`, which
loads none of it; the package still exports `./libv86.mjs` and `./v86.wasm` for a build that
carries them, `check-package` accepts either and holds a present binary to a size floor, and a
launch that selects `emulator` or `hybrid` without the layer is refused with
`cpu: the emulator is not available in this build (engine "…" needs it)` rather than a fetch's
error. `cpu.decompressZstd` left the api: the project's own decoder (step 5.0) replaced its one
caller, and the emulator's decoder is reached directly by the differential test alone. The `jit`
option and the `jit.*` counters stay (the schema is the same on every engine) and report `-1`
under `cork`, which has no emulator compiler; the launcher's per-bundle engine selector is the
owner's. The paired browser table (`--engine emulator` as the control) that would confirm the
target ns per instruction is the owner's to run. *2026-09-22, cork 5.5.*

*Removed 2026-10-31:* the emulator is gone (no submodule, no package exports, no `engine`
option): cork is the only engine. The `jit.*` counters, the `jit` and `engine` metrics and the
boot ROM went with it.

**Direct3D 8's and 9's setters and draws are made in the guest and played by the host at its
next entry; the program is told D3D_OK at the call.** Render, stage and sampler states, transforms,
the material, textures, streams, indices, the declaration and format, shaders and their
constants, the viewport, lights, clip planes, the scissor rectangle, software vertex processing,
`DrawPrimitive` and `DrawIndexedPrimitive` each have a guest routine that writes the call, and a
copy of what it points at, into a command ring in the device's guest memory
(`seam/shadow.js`, `commandCode`); the host hands the run of records to the device in one call
(`d3d9/commands.js`): with the graphics worker, one recorded call the played device makes in
full. One ordered ring, rather than the shadow block's latest values, is what lets a draw wait:
each draw meets the state set just before it. Measured on a node harness of the real engine
path (cork, bridge, seam, recording, a worker thread), a loop of ten calls per draw: the engine
thread's host time fell from 730–825 ms to 450–470 ms per 100 000 draws, its crossings from
500 000 to 100 000. A call the device refuses was answered D3D_OK in the guest, so the refusal
is a divergence once per method, the terms on which the shadow block already took render
states. A null pointer, a count past the most a device of this version has, a recording state
block or a full ring take the host's path, which answers as the device does; while a draw waits
in the ring, a buffer lock other than NOOVERWRITE does too, since the bytes that draw reads are
the buffer's until it is made. Space in the ring is taken with `lock cmpxchg` and a record counts
once its length, written last, is there; and no scheduler slice ends inside a routine the seams
placed (`kernel.atomicCode`), so a thread switched away mid-record never leaves another thread's
entry stopped short of its own calls: a device shared between threads keeps the ring. Direct3D
8's ring carries the same calls in its own shapes (`d3d8/commands.js`). *2026-10-03, 1.8.*
Later in 1.8 the ring took Clear, BeginScene, EndScene, SetRenderTarget, SetDepthStencilSurface,
DrawPrimitiveUP (its vertices copied) and a Direct3D 9 state block's Capture and Apply, on the
same terms: a nested BeginScene or a draw outside a scene is answered D3D_OK and reported once.
While an Apply or a new target waits in the ring the guest's getters go to the host, which plays
the ring before it answers; the setters and draws do not wait. *2026-10-04, 1.8.*

**A reference count is kept in guest memory, and the guest answers every AddRef and Release
that does not cross zero.** The count of a Direct3D resource lives in a word the bridge's
IUnknown routines change with `lock cmpxchg`; the first reference and the last come to the host,
which is where an object's life is decided. Each answer is the count the object holds, so a
program reading counts back (Wine's `get_refcount`) sees what it would on Windows. The played
copy behind the graphics worker never sees the references the guest moved, so the host sends
it the count each host-side AddRef or Release left, not the call: a last Release ends both.
Measured on a node harness of the real engine path: 400 000 AddRef and Release calls took the
engine thread's host time from 293-311 ms to 38-48 ms. *2026-10-04, 1.8.*

**OpenGL's state calls go through a command ring in the guest too, and every other entry plays
it first.** The calls that answer nothing (states, bindings, array pointers, matrices, program
parameters, texture environment and generation, immediate-mode vertices, in `opengl/commands.js`)
are routines in OPENGL32 that write the call and what it points at into the ring of the
calling thread's current context, found through a slot of its TEB the way the system's
`opengl32` keeps its own context there; wglMakeCurrent writes the slot and deleting the context
clears it. With no current context or no room, the routine falls through to the same handler.
OpenGL reports errors only to `glGetError`, which is an entry like any other and plays the ring
before it answers, so unlike Direct3D nothing here is told an answer the context did not give.
Measured on a node harness of a GL title's per-draw pattern (sixteen ring calls per draw), the
engine thread's host time fell from 1091–1144 ms to 627–650 ms per 80 000 draws.
*2026-10-04, 1.8.*

**Where guest memory is shared, what a Direct3D 8 or 9 program unlocks is lent to the graphics
worker, not copied to it.** The record says only where the bytes lie (`remote/lending.js`), and
the worker copies them out of guest memory when it plays the record. Until then the bytes must
stay as they were, so everything on the engine's side that lets the range be written (a lock,
a `GetDC`, a copy the device or its caller makes, the block given back) claims it first: a lend
the worker has not begun is copied into a stash both threads see and pointed there, one it is
reading waits out the copy, one it has read costs nothing. Each lend's room in the stash is taken
when it is lent, so a claim never waits for room or for a record still unsent; a range with no
slot or room left is copied into the batch as before. What the program writes through a pointer
it kept past the unlock now reaches the played device up to when the worker reads the bytes,
not up to the next call that reads them: the same kind of latitude a driver's own deferred
upload takes, and still nothing after a lock that claimed them. A batch holding a lend is sent at
the end of the record that follows it rather than at the end of the turn, at most every quarter
of a millisecond, and any batch goes once a turn has kept it past the batch gap, so a long turn
does not leave the worker idle. Measured on a node harness of a Direct3D 8 program that locks a
256x256 texture once a frame and runs guest code after its present, none of 50 lends needed the
stash and the engine thread's host time fell from 41 ms to 31–38 ms for 13 MB lent; where the
program locks the same texture again before the worker has played the last draw, the claim
copies what the batch would have, and nothing is gained. *2026-10-04, 1.9.* Since 2026-12-07 the lending is Cellar's, placed in the run's memory, so a
root lends only where the RAM lies there (a process in a space); elsewhere its bytes are copied.

**On an arm64 host a process on several executors keeps x86's order between plain memory
accesses only when the page asks for it (`cork.config.ordered: true`).** x86 shows one thread's
plain stores to another in the order they were made, and arm64 does not; cork keeps that order in
its ordered variant, where every integer load and store not through esp is a wasm atomic. Counted
on the arm64 model, that is 13% more machine instructions on a game's main-thread code (7.93 to
8.97 an executed guest instruction), and the flicker it was first turned on for came from a
thread with no thread-local block, not from the order. Locked instructions, `xchg`, the kernel's
objects and the engine's own routines are ordered either way. A program that hands data to
another thread through plain stores alone (a flag after its payload) can see the flag first on
such a host without the variant; `ordered: true` is the switch for it. *2026-10-23.*

*Removed 2026-11-14:* the ordered variant is gone (no `cork.config.ordered`, no emitter path, no
cache-key letter, no `ordered` metric): off by default, it was kept for a cause that was not
the order, at a price nothing measured paid back. Plain integer accesses are plain on every host;
a program that hands data between threads through plain stores alone may see them out of order
on arm64, as `docs/core/limits/processes.md` says.

**At a fault, the status flags may be those from before a write the code after the fault overwrites.**
Both translators drop a flag record that nothing reads before the next write of the same flags
(`deadFlagPass` over the region, `liveFlagsOut` across its blocks), and the analysis follows the
code a block's early exits go on into, not the exception: a page fault, a misaligned SSE access or
a string instruction finished by the interpreter that faults shows the context an `EFLAGS` whose
arithmetic flags may be older than the interpreter's. The handler that resumes the faulting
instruction, as a guard page or a lazily committed buffer does, runs the same code, which writes
those flags again before it reads them. A division counts as reading every flag in the long-mode
translator, since a divide error's handler usually goes on elsewhere. Keeping every record alive
up to every access that may fault would undo most of what the analysis saves. The long-mode gate
compares the arithmetic flags at a divide error only. *2026-10-26.*

**Temporary: 32-bit code's 16-byte SSE operand off its boundary does not fault.** A processor answers
`movaps`, `movapd`, `movdqa`, `movntps` and the memory operand of a legacy SSE instruction at an
address that is no multiple of 16 with #GP. Long mode tests it (`prepareAddress` of `emit/simd.js`,
once for the operands off one pointer), 32-bit code nowhere: such a program goes on. It stands in for
the same test at 32 bits, whose cost is not measured. The test is made if it takes up to 1 % of the
guest's time on recordings dense in SSE; if more, this entry says how much and stays.
The setting `alignedVectors` makes it. A loop that steps by a multiple of 16 is asked ahead of its
turns, at 64 bits too: in dense loops 18-34 % came down to 0-5 %; games are not measured. *2026-12-26.*

**cork needs an engine with WebAssembly SIMD, at 32 bits as at 64.** An engine without it is refused
as the runtime is made, by name, where 32-bit code used to go on with its vectors left to the
interpreter and its x87 and MMX meeting in modules no engine took: a way no gate ran.
Browsers had SIMD before they had WebGPU, which a run needs too. *2026-12-26.*

**An SSE operation on a NaN gives the NaN the host's engine gives.** Both translators compute
float lanes in wasm and do not put the processor's choice of NaN back by hand: on an x86 host the
engine's instruction is the processor's, which keeps the destination's NaN quietened, else the
source's - until the engine optimises: wasm leaves the choice open, and V8's optimised code may
swap an addition's or a multiplication's operands and answer with the source's (`addsd`, `mulsd` of
two NaNs, node 24, after some thousand calls; `x86-corpus.mjs` counts such answers apart); only an invalid operation's NaN (0/0, inf - inf, the root of a negative) is made the
processor's default one, sign set, and only on a host whose own default NaN is positive, an arm64
one. There a NaN operand's payload may come out as that host's rule chooses it. Modelling the
processor's choice after every float operation cost the long-mode translator three vector
operations an operand: a float loop ran 2.3 times slower. *2026-10-26.*

**A NaN an x87 or SSE operation makes carries the host's sign.** An invalid operation (0/0,
inf - inf, the root of a negative) gives x86's default NaN its sign bit set; an arm64 host's
default NaN has it clear. Setting x86's took a compare and a branch after every float operation
on such a host, a quarter of the machine code of an x87 matrix-vector loop (134 instructions of
arm64 for 37 of x86, 97 without it; V8 14.6). Programs compare a NaN, they do not read its sign,
so the translator no longer sets it unless asked (`exactNaN`). Everything else that differs
between the hosts' code, which SSE form a scalar operation takes among it, still follows the host
itself. *2026-10-27.* The scalar forms now hold their low lane in a local on either host; only a
scalar load still differs, loading the vector on x64 and owing it on arm64. *2026-10-28.*

**Reconsidered 2026-12-03: under the frame table no read wraps, and none is folded
(`mmu.md`); kept as written.** **A read past RAM by a small displacement reads the engine's tables.** An untested read wraps
its address into RAM; where a block reads several fields off the same registers and writes none
through them, the registers' sum is wrapped and the displacement (positive, under 64 KiB) added
after, so the host's compiler wraps once for all the fields where it wrapped every address before
(an x87 matrix-vector loop on arm64: 97 machine instructions to 89; x64 fmath 5 % faster). Such a
read off a pointer within 64 KiB of RAM's end now reads the tables that follow RAM, where it read
RAM's start before; the processor would have raised #GP either way. *2026-10-27.*
A negative displacement, and one of 64 KiB or more, now shares a wrapped sum too: the fields
within 64 KiB of each other wrap the registers' sum plus the lowest of their displacements, and
each load takes the rest as its own offset, as the positive ones now do too (a frame's locals
below its pointer, an array's fields at an absolute displacement off a scaled index). The address
is the processor's wherever it lies 64 KiB or more into RAM. Below that, where Windows maps
nothing, a read whose address is smaller than the offset its load takes past the wrapped sum
reads the tables past RAM at the same offset, where it read RAM's first 64 KiB: a field read
through a null pointer in a block that also reads below that pointer finds the page flags there,
not the zeroes a null page holds. *2026-10-28.*

**A process's threads spread over its executors, and its own executor keeps itself for the host's
answers; nothing is moved on reckoned gains.** Each thread runs on an executor of its own, the
host-bound and called-back threads kept on the process's executor; while a thread is pinned to the
processor that executor plays (a game's main thread, pinned to the first), another executor plays
it. The scheduler used to move threads onto the process's executor and off it, and trade a pinned
thread's processor with it, each time its reckoning of the threads' waits said the move gained: a
Call of Duty 4 run on an M4 with the trade made and held had frames of 34 ms at the median and
130 ms at the 95th percentile, and spread with no trade ran without freezes at about 45 frames a
second in its heaviest scene (the owner's observation, not a controlled A/B). The free host has
been the default since 2026-10-21; the placement on gains, the trade and `cpu.freeHost: false`,
the one way into them, are gone. `cpu.placement: 'concentrate'`, every thread taking turns on the
process's executor, stays as a debugging switch. *2026-10-31.* A thread at home on the process's
executor is not sent away for a visitor there that mostly runs under 2 ms between two waits
(`VISIT_MS`, chosen): a sound thread's few microseconds sent a game's main thread to another
executor for the whole run, each of its calls crossing back. It waits the visitor out; nothing is
moved on a reckoned gain. *2026-12-22.* Nor is a thread that ran there last, whatever its home, as
long as visits cost it a tenth of what it runs or less (`VISIT_SHARE`, chosen; settled by what a call
costs from another executor, on a real machine: the visits' share at which staying costs as much as
the calls would): short visits can fill an executor, and the thread that stayed had a fifth of it
while the other idled. Doom 3's load
is one thread's work, that thread at home on the second executor: its sound thread's 0.3 ms sent it
there 477 times, for 84 % of the load's instructions, and 198 084 of its calls crossed back; now 16
times, for 0.2 %, and 1022 (512 MB, two executors, a run each). This says on which executor a thread
runs; whose turn it is among equals on one is A311. Past that tenth, or beside a visit of 2 ms or
more, the one that runs shorter between its waits goes to the other executor and the longer stays:
while the longer went, Doom 3's main thread did half its work in play there (12 of 25 thousand
million instructions in 105 s of the demo's Underground), its draws crossing back; now 0.4 %, as
with neither rule. Two shapes pay for it, seen in the scheduler's fake and in no program: two threads
of about 3 ms of work and 3 of wait beside a long one at home on the second executor had 1576 ms of
work a second between the three and have 1439, the long one sharing the first where it had the second
to itself; and of two long threads the one here pays for a visitor alone. One case is left as it is:
a thread first run while a visitor has this executor goes to its home and is called back only when
nothing runs here for `IDLE_RECALL_MS`. Counting short visits as idleness was tried for it, ten ms of
it undone by each of theirs, and not taken: no program has shown the case. One whose engine's thread
answers such calls by the ten thousand would.
*2026-12-24.*

**Visual C++ 7.1's to 10's x87 transcendentals are the host's functions, not the runtime's SSE2
code.** A call to `_CIsin`, `_CIcos`, `_CItan`, `_CIatan`, `_CIasin`, `_CIacos`, `_CIlog`,
`_CIlog10`, `_CIexp` or `_CIpow` in a program linked with one of those runtimes (PhysX 2.7-2.8,
3DMark06's PhysX, Call of Duty 4's executable, 3DMark 11's workloads) is formed as the host's own
function for it (JavaScript's `Math.sin` and the rest), its result put on the x87 stack in the
argument's place, where the runtime takes its SSE2 routines, as it does on every processor with SSE2
and so on the one cork reports. Against the runtime's own code (`msvcr71.dll`, `msvcr80.dll`
8.0.50727.42 and `msvcr100.dll`, `tools/generators/crt-dictionary.mjs --verify`, 400 seeded arguments from
2^-70 to 2^70 a function, its SSE2 path at full and at single precision) the results lie at most a
unit in the last place apart, and agree in everything else the caller sees. The x87's own
instructions were not taken: they round to the precision control, which the SSE2 code ignores, and
their way to `exp` and `pow`, `f2xm1` and `fscale` after a product by a logarithm, lost hundreds of
units in the last place. An argument where the runtime reports an error through `errno` or its
result would overflow or underflow (a logarithm of zero or less, an arcsine past 1, a power of a
base of zero or less, `exp` past 709 or below -708, a power whose result's exponent passes 1000, a
sine of 2^63 or more, a NaN or an infinity) is left to the function's own code, and so is an
arctangent of a magnitude past 2^50 or, unless zero, below 2^-20, which the runtime's SSE2 code
answers with the x87's arithmetic at its precision control. *2026-11-12.*

**B13. A thread's stack reserve of up to 2 MiB lies in one run of RAM frames, in full.** Under the
MMU ([`mmu.md`](mmu.md)) a region finds the stack's frame delta once and every access through esp
adds it, where looking each up was a quarter to a half of the table's cost: stack accesses are
25-51% of the micro workloads' accesses. The price is RAM for the whole reserve, not for what the
thread touches - tens of threads by 2 MiB, against the gigabytes the MMU exists to save - and the
run is pinned (never compacted or paged out). The thread's state holds the run's committed bounds;
a region's prologue uses the delta only where the stack's window of accesses lies inside them, and
a larger stack, a fiber's or a program's own runs a variant of the region without it. Where no
run is free for the whole reserve, the bounds are those of the row the stack's top lies in
(2026-12-25: until then the whole was named as if it lay in one). Revisit if a
title's threads make the pinned reserves a measurable share of the bottle. *2026-12-01.* Over a
space's one run a store through esp goes untested while pages of the run are away too, as none of
those is a stack's: a page pinned stays where it lies, and each stack is looked at as it is named
(`holdStack`). One that lies elsewhere than at its place in the run, as where another space had the
place first, or could not be pinned, has every store through esp tested for the process whenever a
page is away (`stackAstray`); the plain store would go to whoever has the place. What is left is an
access off esp past its own stack's ends, a fault of the program's (A285). *2026-12-25.* A stack
past the last place of the run has none, so every store through esp is tested from then on, whether
a page is away or not. Stacks are pinned up to half of the RAM together: one past that is paged as
any memory, its stores tested, where pinning more than all of it never ended. *2026-12-26.*

**B14. Withdrawn 2026-12-23** (the first thread begun a frame, 64 KiB, below its stack's top, for a
day): the stack's last frame has SEAM in the frame table and is dear to reach through it, but a
process lies in one run at both widths now (A288), whose code looks at no SEAM, and a program can
see how far its stack pointer is from its thread block's StackBase, where a packed one's loader may
look. What reads the table still pays, a process with no run or a region gone from it: 15.0 machine
instructions for 8.1 where a decompressor's window lies in that frame
([`long-space-runs.md`](long-space-runs.md)).

## C. Process model and porting

**Process replacement, not two processes in one address space or two machines.** `CreateProcess`
records a request; the parent keeps running; when it exits or waits on the child's handle, the
engine tears the app down and rebuilds it on the child's image. The alternatives cost real things
this project doesn't have a use for yet: two processes in one realm needs per-process handles,
heap, module table, message queue and registry plus region release and image relocation (weeks,
and still blocked behind "cpu: already booted"); two machines needs a second emulator and a
cross-machine channel to model a launcher that often exits within milliseconds of spawning.
Replacement gets the common case right at near-zero cost and, crucially, makes the classic
`0x400000`-collision impossible rather than solving it, because there is only ever one image at
that address. What it gives up: a parent that must run genuinely alongside its child (Battlefield
2's installer is the concrete case, tracked as work, not solved by this design).
`CREATE_SUSPENDED`+`WriteProcessMemory`+`ResumeThread` is handled as deferral: writes into a
suspended child are recorded as patches against an image that doesn't exist yet, and replayed once
it is mapped: no cross-process memory needed. *2026-09-07, `c3e8db9b`; built `2026-09-08`,
`6bb72c18`.*
A parent that waits on its child now goes on after it: the child runs on a second machine built
beside the parent's, which stays paused where it blocked, and the parent's wait is answered with
the child's exit code once it exits, the files and registry the child wrote copied back. Only one
of the two machines runs at a time, so this is still not two processes executing at once; the
Battlefield 2 installer's shape (run a stage, wait, go on) is what it covers. *2026-09-24.*
`roadmap/v2/` plans processes side by side, each in a worker with its own memory (stage 2); until
that lands, this decision stands. On the `cork2` branch the copying is gone: the run's processes
share one registry hive, one volume (the drives, their writable layers and the bundle mount) and
one numbering of process and thread ids, so a child's writes are its parent's as they are made.
*2026-10-05.*
Reconsidered: **a child runs beside its parent from `CreateProcess` on, at every concurrency.**
At concurrency 1 a child used to have no machine until its parent waited on it or exited, when it
was run in the parent's place; a parent could therefore never reach into it (`VirtualAllocEx`,
`ReadProcessMemory`, `WriteProcessMemory`, `SuspendThread` on its thread, `GetThreadContext`), and
a parent that spun on `GetExitCodeProcess` or its message loop had to be detected as waiting. Now
the child's machine is built when `CreateProcess` returns and takes turns with its parent on the
same thread (in a worker of its own at concurrency 2 and 4, as before); `CREATE_SUSPENDED` builds
it with its first thread suspended until `ResumeThread`; a wait on its handle is a wait on the
manual-reset event its exit sets; a launcher that exits leaves its child running, and the run's
code is the last process's. A call a parent makes in its child is sent there and made with the
child's own kernel32 (`kernel32/cross-process.js`), whichever way the child runs; a seeded gate
(`cross-process.itest.js`) compares what the parent sees down the three ways. Rejected: (B), a
child left lazy until its parent first reaches into it, then started beside it. It changed less,
but kept two ways for a child to run at the default concurrency, chosen by whether the parent
happened to touch it, the second without a gate; and a program cannot tell why its child had not
started. *2026-10-26.*

**Only Windows system libraries are reimplemented; a redistributable middleware runtime is ours to
reimplement too (§B above); anything else a game ships in its own directory is loaded and run as
real x86.** `mss32`, `bass`, `openal`, `a3d`, `binkw32`, `smackw32`, `glide2x`, `galaxy` are
therefore read only for knowledge, never implemented. `d3dx9` is the one case with a third option:
the engine ships the June 2010 DirectX End-User Runtime as a read-only system volume and the
loader runs the real `d3dx9_24…43.dll` from it whenever a program doesn't bring its own; the
engine's own `d3dx9_25`/`26`/`27` stub tables (`layers/win32/d3dx9/`) still answer a program that
ships neither: the fallback now, not the primary path. *2026-09-07, `42e8e9bc`.*
Reconsidered: the engine no longer carries the DirectX End-User Runtime. It was Microsoft's binary
fetched into every build to stand in for a setup the engine answered as already run, so a title's
installer never ran the `DXSETUP` it brought, and whatever that setup could not do here stayed
hidden behind a runtime nobody installed. The setup a title brings now runs as the child it is
and puts the `d3dx`/`d3dcompiler` libraries in `system32`, where the loader already looks; the
engine's `d3dx9_*` stub tables answer a program whose installer never ran. The Visual C++ and
.NET redistributables are still answered as already run, since the engine carries the C runtime
itself. *2026-09-26.*
Reconsidered for Visual C++: the engine carries only the older C runtimes (`msvcrt`, `MSVCR71`,
`MSVCR80`, `ucrtbase`), so an installer that started `vcredist_x86.exe` for the 2010 runtime got
an answer of "installed" and left a program whose `MSVCR100`/`MSVCP100` imports nothing could
bind. The Visual C++ redistributable now runs as the child it is and installs its libraries into
`system32`; .NET and OpenAL's installer are still answered as already run. *2026-11-07.*
Reconsidered for OpenAL: a rule on the file name `oalinst.exe` is a per-program branch, and it
left `OpenAL32.dll` out of `system32` for a game that looks for it there. No setup is answered as
already run by its name now: `oalinst.exe` runs as the child it is, as the Visual C++ and DirectX
setups do. The one setup the engine plays itself is the .NET Framework 4's, which is known by its
version block and not its name, and is A249's (`programs/netfx.js`), not a spawn rule.
*2026-11-30.*

**A constant table entry whose name another entry in a different register set shares is set
with it.** fxc compiles a model 3 loop over an `int` uniform to `rep i#` and lists the uniform
twice in the CTAB, once in the float registers arithmetic reads and once in the integer register
`rep` reads; Wine's conformance tests cover each register set's layout but never such a pair. A
setter given the name (`SetInt`, `SetValue`, ...) writes both, each in its own set's layout,
so the loop counts what the program set rather than what the integer register happened to hold.
*2026-10-08.*

**FindActCtxSectionStringA/W are not exported until activation contexts are built from
manifests.** No context exists here, so the only answer the lookup can give is "not found",
and the Visual C++ 2005 runtime (msvcr80, vcomp, reached through GetProcAddress) takes that
answer for a load without its manifest and stops the program with R6034 before the program's
first instruction. Absent, the runtime treats the system as one without side-by-side support
and runs. Removed on 2026-09-09 (16110a45), added back by an export audit on 2026-10-08
(884102c9) and Gothic 3 met R6034 at vcomp.dll that day; kernel32's system.test.js now fails
if the names come back. *2026-10-08.*

**Reconsidered: FindActCtxSectionStringA/W are exported, activation contexts being built from
manifests.** The condition the entry above names is met: a context is built from the program's
manifest (its RT_MANIFEST 1 or `<program>.manifest`), a library's RT_MANIFEST 2 and CreateActCtx,
its dependencies found as Windows finds them (A57), and the loader takes a DLL a context names
from where the context puts it. The runtimes' check was read from Microsoft's binaries rather
than guessed: msvcr80.dll and vcomp.dll (8.0.50727.6195) look themselves up as a DLL redirection
of the active context, refuse a load from the system directory, and accept one from WinSxS or
beside their assembly's manifest; msvcr90.dll makes the same check. `tools/run/vcredist-matrix.mjs`
runs Microsoft's own vcomp.dll and msvcr90.dll in the engine through seven layouts each --
the runtime and its manifest beside the program, in its assembly's folder, named by an embedded
or an external manifest, loaded with LoadLibrary, installed (only in system32, presented by the
store), and named by no manifest -- and each runs or stops with R6034 exactly where Windows does
(2026-10-27, all 14 rows agree). msvcr80.dll is the engine's own (`runtimes()`), so a program
importing it runs even with no manifest, where Windows stops it. kernel32's system.test.js now
runs the check's logic over each layout instead of guarding the names. A Visual C++ 2005 title
(Gothic 3, R6034 at vcomp.dll on 2026-10-08) must be checked before this reaches main.
*2026-10-27.*

**A periodic multimedia timer that has fallen more than a period behind fires once, not once per
tick missed.** Its next due time moves to the first tick of the same grid still to come, and the
ticks passed over are counted (`multimediaTimers.skipped`). Re-armed from its due time alone, a
callback slower than its period owed more ticks with every one, and the time-critical timer
thread took the processor at every turn: Delta Force's 33 ms timer was measured 2.3 s behind
and still falling, the main thread getting what was left. What Windows does with ticks a late
callback missed was not measured. *2026-10-11.*

**A run-time LoadLibrary of a name the engine's table answers does not load the system
directory's copy beside it.** Static imports and a loaded library's own dependencies already
took the table's module, which is mapped from the start; only LoadLibrary searched the system
directory first, so a process could hold an installer's d3dx9_24.dll beside ours: the
installed effect compiler then made fx_2_0 bytecode our D3DXCreateEffect was asked to read
(Battlefield 2). A copy beside the program still wins. This narrows the 2026-09-26 entry above
(the installed runtime in `system32` is what loads): for a name the table answers, it is not,
whichever way the library is reached. *2026-10-11.*

**The machine has one card, one record that everyone who is asked reads.** `win32/devices.js`
(`VIDEO_CARDS`) holds a known card a shader model - PCI vendor, device, subsystem and revision, the
driver's version and date, the shader versions - and DirectDraw, Direct3D 8 to 11,
DXGI, the driver's file, EnumDisplayDevices, SetupAPI and the registry, WMI and DxDiag answer from
it (`video-card.itest.js` asks each, at both widths). A program that picks its render path from a
card database knows the cards of its years and takes its weakest path on one it does not: shown
the browser's vendor with device id zero, Far Cry took a GeForce 4 path; shown a Radeon 9800 with
model 3 beside it, its 2004 Cg compiler knew no newest profile and failed. The name stays
Bottlify's everywhere, the driver's file too, whose version is the card's.
The ids are pci.ids'; subsystem, revision, driver version and date are what DxDiag wrote on one
machine each, as posted: a GeForce4 Ti 4600 (matrixgames.com, t=69238), a Radeon 9800 Pro
(matrixgames.com, t=71727), a GeForce 7800 GTX (doom9.org, t-111073), a GeForce 8800 GTX
(vistax64.com, 99499) and a GeForce GTX 480 (community.telltalegames.com, 508676). A driver is the
card's whatever Windows the bottle has, so an 8800 on XP names a Vista driver.
The card's memory is a quarter of the bottle's RAM, whichever card it is, and not the board's own
(the owner's word, 2026-12-25): a game sizes its textures by it, and here they lie in the tab, which
the player chose the size of with the bottle. A bottle of 512 MiB so tells of 128 MB, where a game
may start at a lower quality than its card would; `graphics.videoMemory` says another number.
A bottle that names no card (`gpuProfile`) is shown one of its graphics' years: the GeForce4 for
DirectX 7 and 8, the 8800 for 10, the GTX 480 for 11. DirectX 9 and no choice keep the browser's
card until games have been run with each (`choice.js` `DIRECTX9_CARD`), and so does OpenGL.
Direct3D 9 has the depth format INTZ beside the cards whose drivers had it (GeForce 8 on, by Aras
Pranckevicius' "D3D9 GPU Hacks") and the browser's: the depth itself in every channel, at one point
whatever the filter, as WebGPU filters no depth, so CheckDeviceFormat says no to filtering it.
And the target format NULL (from the GeForce 7800 on): a colour target that is none, no texture and
no attachment of a pass.
`nvapi.dll` and `nvapi64.dll` are beside an NVIDIA card alone, as its driver brings them, from
release 81.20 on (NVIDIA's own system requirements for them), so not beside the GeForce4: they give
the driver, the one GPU and its name, and no SLI. An interface they lack is absent and said, the
driver's version among them for the browser's card, whose driver is not known.
A card changed under a bottle - by its settings or by a later version of this engine - is another
card to a program at its next start, as a card exchanged in a machine is: one that kept the old
answer in its settings asks or sets itself up again. SetupAPI has the new one alone. *2026-12-24.*

**On XP the DirectX libraries carry the system's build, not the DirectX version.** DirectX 9.0c is
part of Windows XP, and its files there are at the system's build: Service Pack 3's 5.3.2600.5512
for `ddraw`, `dsound`, `dinput`, `dinput8`, `d3d8`, `d3d9`, `dplayx`, `dpnet`, `dpnhpast`,
`dpnhupnp`, `dmusic` and `dmime` (`kernel32/versions.js`, `components.files`, beside A39's).
GetFileVersionInfo answered them with the registry's DirectX, 4.9.0.904 (what the files are where
a redistributable put DirectX 9.0c on Windows 2000 or 98), and a DirectX 9 setup comparing its own
5.3.1.904 found the system's older, failed to back it up and asked for a restart. The registry still
says 4.09.00.0904; a library XP does not ship (the D3DX DLLs, XInput) and every DirectX library under
Windows 2000 still name the bottle's DirectX. The numbers are Service Pack 3's as published and were
not read off a machine. *2026-10-15.*

**A41 revisited: a library standing in the system folder gives way to a setup that writes it.** A
DirectX setup opened `system32\d3dx9_26.dll` for writing to see whether it was in use, was refused,
and put its copy off to a restart. Opened to be written, a stand-in now becomes a file on the volume
that the program writes; read, it is still nothing but the engine's. What a setup puts in the
system folder is never in its way, and a program that loads the name still gets the engine's own
library (the loader's `ours` rule). A setup that only opens one to look leaves an empty file there,
which is no library the loader takes. *2026-10-15.*

**A41 revisited again: a library standing in its folder reads as its image, and stands where it
is installed.** A DRM wrapper around a 64-bit Steam game (SteamStub) loads the Steam client from
the folder the registry names, asks GetModuleFileName where it is and opens that file to read it;
the module said `system32\steamclient64.dll` and the open was refused, and the game stopped at
"Application load error". A library this build implements now stands in the folder it is
installed in -- the system folder, or Steam's for the Steam client while one runs -- and
GetModuleFileName answers that folder; opened to be read, the file holds the library's image as
it lies in the process's memory, its size what GetFileSize answers. Opened to be written it is
still the setup's file, as above. *2026-10-31.*

**DirectX's setup is the engine's: a title's `dsetup.dll` and `DXSETUP.exe` answer that DirectX is
in place.** DirectX 9.0c is part of XP, and on XP SP3 its redistributable finds every file of it in
the system folder at a newer build and installs only the D3DX helpers. Here the system folder holds
only the libraries the engine implements, so a redistributable copied XP's DirectX over it (305
files into system32, `DLLCache`, `drivers`, `inf`) and, as it does for any file it copies on XP
outside `RegisteredPackages`, answered "succeeded, restart needed"; a game's installer then stopped
at a restart nothing here makes. Now `DSETUP.dll` is answered from the engine's table whoever's copy
a program loads (a runtime, as the sound layer's MPEG provider is): `DirectXSetup` installs nothing
and succeeds without a restart, `DirectXSetupGetVersion` names the bottle's DirectX, and
`DirectXSetupGetEULA` reads the licence the program's own redistributable carries (`dsetup32.dll`,
`DATA/SETUP_AGREEMENT_<language>`, beside the copy it asked for). A `DXSETUP.exe` a title brings
(known by its version block, Microsoft's `dxsetup.exe`, not by its file name) is run as a program
of the engine's that exits with 0 and shows nothing. The D3DX helpers are not put in the system
folder; the engine answers them whether or not a file is there. Revisit if a title is found that
reads a D3DX helper's bytes from system32 rather than loading it. *2026-10-15.*
Reconsidered: the engine answers D3DX 9, but not D3DX 10 and 11, the shader compilers, XAudio2 or
XACT, and its D3DX 10 table refuses to compile HLSL. A setup that installed nothing left a program
importing `d3dx10_43.dll` with the engine's table and no compiler behind it. The `DXSETUP.exe` run
in a title's setup's place now installs the optional components' cabinets beside it
(`Jun2010_d3dx10_43_x86.cab` and the like) by their Windows NT INFs, as a Steam bottle's install
already did (A67); the system's own DirectX cabinets are still left alone, and still no restart
is asked. A library whose imports the engine's table covers stays the engine's (the loader's rule
for a system copy). *2026-11-07.*
A runtime's package that lays DirectX's setup down with its cabinets for a custom action to run
(XNA Framework 4.0's: X3DAudio, XAudio2, XACT, which its assemblies import) has the cabinets
installed the same way when the package is applied; the action itself is not run. The COM
servers among them (XAudio2, XACT) are left unregistered, said. *2026-11-17.*
Reconsidered: unregistered, XNA's XAudio2 was refused by CoCreateInstance and a title had no
sound. Each library an INF registers ([DllRegisterServer]), and each a package's SelfReg table
names, is now left for the bottle's next start as a RunOnce value, `regsvr32.exe /s "<path>"`,
which the session's logon runs (A261): the library's own DllRegisterServer, as the setup calls
it. *2026-11-17.*

**The screen is composed as Windows 7's desktop window manager composes it, not drawn into as XP's
is.** On XP every window draws straight onto one screen, clipped by the windows over it, and a
window that goes, moves or is raised leaves the windows and the desktop beneath to repaint what it
uncovered; a program that does not (a wizard busy copying files, a skin that paints in a
different window than the one uncovered) leaves a dead dialog's pixels on the screen. Here each
top-level window has a surface of its own, its whole rectangle; its contexts draw on it unclipped by
other top-level windows; and the screen is the desktop's background with the shown windows copied
over it, bottom to top, where their regions keep them (`graphics/gdi/screen.js`). A top-level window
moved, raised, hidden or destroyed paints nothing and asks nothing of anyone: the screen is composed
again. Inside one top-level window the XP rules stay (siblings, WS_CLIPCHILDREN, a child moved
copies its bits and its parent paints the strip). A screen context (`GetDC(NULL)`) draws over the
screen as shown, which stays until the screen is composed again, as with the window manager. The
cost is a surface per top-level window, a few megabytes each. *2026-10-15.*

**The Visual C++ C runtimes are the engine's; the C++ libraries are the program's own copy when it
brings one.** MSVCR80 is answered by the engine even beside a copy the program carries: it is
msvcrt's functions with the names Visual C++ 2005 added, the calls a program makes per character
or per pointer run as guest code, and one runtime serves every module instead of a second for the
translator to carry. MSVCP71/80 are not: their exports are counted in thousands, the iostreams and
locales among them are objects whose layout and virtual tables a program's own inlined header code
reads, and a partial table in front of a program's copy left F.E.A.R.'s imports unbound. The
engine's `std::string` (MSVCP80/71) answers only a program that brought no copy (PhysX in
Mafia II) and grows by what the bundles import. MSVCR71 likewise, until its exports are
checked against the real list. *2026-10-15.* The other years' runtimes: A330.

**The machine has a page file, as large as its memory.** `GlobalMemoryStatus(Ex)` answers a
commit limit of memory and a system-managed page file the size of memory, as Windows 7 is set up
by default; a program refuses a machine whose limit is no more than its memory (paging turned
off). Physical memory stays the arena, as WMI reports it. *2026-10-15.*

**A full-screen Direct3D 9 device is one of the display's modes.** `CreateDevice` and `Reset` with
`Windowed = FALSE` and a back buffer of no display mode's size (0x0 among them) answer
`D3DERR_INVALIDCALL`, as Wine's test_reset sees Windows do; only a windowed device measures its
window for a size of zero. Making such a device at the display's size instead left a program
laying out a screen of 0x0. *2026-10-15.*

**A graphics resource's memory starts on a 16-byte boundary.** Every surface, texture chain and
vertex or index buffer storage, the spares a DISCARD moves a dynamic buffer onto among them, comes
from the guest heap aligned to 16 bytes (`RESOURCE_ALIGNMENT` in `app.js`), where the heap's own
boundary is 8. Direct3D's documentation promises no boundary; Wine keeps every resource on 16 and
gives up a GL mapping a driver hands back off it, because programs write what they locked with SSE
stores. One checks the pointer a DISCARD hands back and, given one off the boundary, unlocks and
draws nothing it would have written there that frame: Call of Duty 4 skins its animated models into
such a buffer, and with the buffer's storages taken in turn they showed in two frames of four.
Levels inside a texture's chain stay packed, as in Wine, so only a chain's first level is on the
boundary. *2026-10-21.*

**An element past its stream's stride is read from the vertex's last bytes.** A vertex declaration
may name elements beyond the stride its stream is bound with: one declaration naming four
coordinate sets and a lightmap's set at offset 24 is bound over meshes of one, two and three sets
(strides 12, 16 and 20), and the program's shaders read the lightmap's set through it. WebGPU
refuses such an attribute, and reading the next vertex's bytes there put the lightmap coordinates
of one vertex at another's diffuse ones: the lightmaps landed off their atlas tiles in streaks. The
vertex's own last bytes are its last coordinate set, which is where the mesh holds its lightmap
coordinates, and what a set the mesh lacks repeats. An element wider than the stride is refused
still. *2026-11-01.*

**A233. The engine's range is cut out of a 32-bit process's heap at 0x14000000 when nowhere lower
holds it.** A memory that grows keeps the engine's tables and the other executors' pages in the
guest's own space, about 20 MiB an executor and 8 more: at the top of the libraries' space under
the thread stacks, or at the heap's start where it ends short of 0x10000000. Four executors or more
fit neither, and without a range every process committed its whole RAM at its start (2.1 GiB a
process on eight). Past 0x10000000 and the few megabytes above it, the bases a library is most
often linked for, the heap gives the range up as it gives a library that cannot move its span. A
library linked to load inside the range cannot be loaded; one that can move is moved. *2026-11-07.*
Since 2026-11-13 only the other executors' pages are cut out there, the first executor's tables
and their shared record staying at the top of the libraries' space: the memory starts as it does
on one executor and reaches the cut range when another executor opens, where every process on
eight executors started at 512 MiB.

**A234. D3DX 10 asked for a size its file holds as a level takes that level, where the format
has no codec here.** D3DX 10 and 11 filter the first level down to a size asked; this loader does
so for every format it reads and writes (texels of whole-byte, packed, signed and float channels,
BC1 to BC5). For one it does not (BC6H, BC7, signed BC4 and BC5, pairs, R1), a size the file holds
as one of its levels takes that level and the ones below as the file has them, the file's own
levels being the same picture made by its author's tool; any other size is refused with
`E_FAIL` and said. *2026-11-08.*

**A235. A managed program runs under the bottle's Mono at `C:\Windows\Mono`, told to check for
null references itself.** `mscoree.dll` is ours and does not carry a CLR: `_CorExeMain` loads Mono's
own Windows build (`bin\libmono-2.0-x86.dll`) from that directory as an ordinary library and runs
the process's assembly through Mono's embedding API (`mono_set_dirs`, `mono_jit_init_version` with
v4.0.30319 whatever runtime the assembly names, `mono_domain_assembly_open`, `mono_jit_exec`),
then ends the process with what Main returned; `_CorDllMain` answers TRUE for the managed libraries
Mono maps. Before it starts, `explicit-null-checks` is added to the process's `MONO_DEBUG`: a read
through a null pointer finds zeros here (A79), and Mono's JIT otherwise finds a null reference only
by the fault such a read raises on Windows. A bottle without the runtime runs no managed program,
as a machine without .NET runs none, and the loss is said. *2026-11-08.*
*Withdrawn 2026-11-11: the engine has no .NET runtime, mscoree or fusion of its own; a bottle
runs the .NET Framework its setup installed.*

**A236. D3DX 10's TRIANGLE filter is a tent, and its blocks are made by our own BC encoder.**
Wine's d3dx11 tests measured D3DX's filters on Windows: POINT (a 16.16 fixed-point step), BOX
(two by two, half rounding up) and LINEAR (the four texels around each centre, wrapping at the
edges) are reproduced, LINEAR to within one in the last bit where a texel falls exactly half way.
TRIANGLE is a tent as wide as the scale: Windows' own filter weighs its neighbours otherwise, and
its numbers are not derived from a published algorithm. A level of blocks that is not whole
blocks, and any level made or converted into BC1 to BC5, is encoded by this loader's encoder,
whose endpoints and indices differ from Windows' where several encodings come equally close. The
sRGB curve is the power 2.2 the tests show, held to 0 to 1; Windows reads a float above 1 past
the end of its table. *2026-11-08.*

**A237. A .NET runtime's folder holds the engine's `fusion.dll`, and `WineFakeDlls` is answered
by what stands there.** Wine's fusion tests reach the library as programs do, through mscoree's
`LoadLibraryShim("fusion.dll", "v4.0.30319")`, which loads it from the runtime's folder; a bottle
with Mono has those folders but not the library, and wine-mono's support installer asks for it
there with Wine's own INF directive, `WineFakeDlls`, which Windows' setupapi does not know. A
library the engine implements as a runtime's own (`fusion.dll`) now stands in each runtime's
folder (`Microsoft.NET\Framework\v2.0.50727`, `v4.0.30319`) while the folder is there, as A41
stands the engine's libraries in the system folder, and loads as the engine's table. `WineFakeDlls`
is carried out with an install section's files: the folder each line names is made, and a library
that does not stand there afterwards - `ngen.exe`, `mscorwks.dll` and the other runtime parts
wine-mono places as Wine's fake images - is said as not provided. The global assembly cache is
the Windows folders and nothing beside them; Mono's own cache is not listed in it. *2026-11-08.*
*Withdrawn 2026-11-11: the engine has no .NET runtime, mscoree or fusion of its own; a bottle
runs the .NET Framework its setup installed.*

**A238. Media Foundation describes media and plays none.** `mfplat`'s objects (attributes, media
types, memory buffers, samples, events) are whole, but there is no pipeline behind them: no
source resolver, decoder, transform or work queue. `MFTRegister` is refused with E_ACCESSDENIED,
what Windows answers a user who may not write the machine's registration; a source reader is
refused for a file that is there with MF_E_UNSUPPORTED_BYTESTREAM_TYPE, what Windows answers for
a container it has no source for, and the loss is said with the file's name; a sink writer is
E_NOTIMPL, also said. A video media type has no MFVIDEOFORMAT (`GetVideoFormat` answers NULL)
and no AM_MEDIA_TYPE (MF_E_UNSUPPORTED_REPRESENTATION); an audio type's is its WAVEFORMATEX, or
WAVEFORMATEXTENSIBLE past two channels or with a channel mask. *2026-11-08.*

**A239. DirectWrite's system fonts are gdi32's outline faces, written as TrueType tables, and a
glyph is a character.** No font file ships, so the system collection holds the faces gdi32 draws
(its table without the bitmap faces and the substitutes), each family with the faces Windows
ships of it (Tahoma regular and bold, so an italic Tahoma is an oblique simulation), at
`C:\WINDOWS\Fonts\<name>.ttf` through the local file loader. Each face's file is made from what
the font engine measures of it at 128 pixels, in 2048 units to the em: 'cmap' (every character of
the Basic Multilingual Plane but the surrogates to the glyph of its own number), 'head', 'hhea',
'hmtx' (a long metric for each glyph up to U+024F; DirectWrite's own advances are measured for
every glyph), 'maxp', 'name', 'OS/2' and 'post', so metrics, glyph indices and TryGetFontTable
read tables like any file's; there is no 'glyf', no 'GSUB' and no 'GPOS'. Without an engine
(node) the measurements are estimates of Arial's and Courier New's proportions. Shaping is a
glyph a character, mirrored in right to left runs: no ligatures, no reordering, no OpenType
features. Bidi levels follow the Unicode algorithm's strong, number and explicit embedding rules
without isolates or bracket pairs; line breaks follow UAX #14 for spaces, hyphens and
break-after characters, brackets, mandatory breaks and ideographs. A run is drawn from the
browser's glyphs, as GDI's text is; a face a program loads from a file is measured from its own
tables but has no rasteriser, and its texture is empty, said as a loss. Text formats, text
layouts, typography, trimming signs and glyph outlines are refused with `E_NOTIMPL`, and said.
*2026-11-08.*

**A240. The WebBrowser control navigates and draws nothing.** Internet Explorer's control
(`CLSID_WebBrowser` and its version 1 class, in ieframe.dll and shdocvw.dll) is made, takes its
client site, reads the site's ambient properties, makes the three windows IE makes in the site's
window ("Shell Embedding", "Shell DocObject View", "Internet Explorer_Server"), activates in
place and UI-activates through the site, frame and document window, is moved and deactivated. A
navigation runs as IE's does: the ready state goes to loading, BeforeNavigate2 is fired (a sink
may cancel), the download begins and ends at once (to the container's command target when it has
one, else DownloadComplete), then from the control window's message loop NavigateComplete2,
TitleChange and DocumentComplete come, with the location, title (the address), history and ready
state kept. There is no HTML engine: the page is not drawn (the server window shows the white of
an empty page) and there is no document, so `get_Document` answers NULL and the document's
commands (`QueryStatusWB`, `ExecWB`) E_UNEXPECTED, as IE answers before a document is there. The
page not drawn is said as a loss once for each address. The class's type information is its
coclass attributes alone; the InternetExplorer application object is not there. *2026-11-09.*

**A241. A GOG build is installed as Galaxy lays it out, without Galaxy's install script.** A
generation-2 build is installed in one language - the browser's, else English, else the first the
build has - with the depots for that language or every one (`*`) and for a 64-bit machine, of the
products the account owns; its dependencies' files beside the game's, a game's file over a
dependency's of the same path, and the redistributables among them applied by their packages as
Steam's are (A67), the program each names taken as named. A file GOG flags `support` (settings,
icons, the script interpreter's own) goes under `__support\` by its path, not over the game's
tree. The build's `goggame-<id>.script`, which Galaxy's script interpreter runs on a person's
machine (registry values, copies of support files), is not run: the install says so. The program
started is the primary play task of `goggame-<id>.info`, with its arguments; its working folder
is not carried, the program starting in its own folder. Generation-1 builds are refused with what
they are. *2026-11-12.*

**A242. A process gone gives its frames back to the run; no process takes a gone one's memory.**
Every process is a space of the run's one memory (`roadmap/one-machine-buffer.md`): what it held
comes back by Cellar as its space ends, and a frame is given zeroed. The memories of gone
processes a run once kept and handed to the next (zeroed where the next was given them, a
reserved page reading the gone process's bytes until it was committed) are gone with the
memories of a process's own. *2026-11-13, replaced 2026-12-13.*

**A243. The tab's memory is one budget, counted by kind, each process holding its part apart.**
A browser ends a tab past a line of its own (Safari on iOS near 1.7 GB), and a person who sets a
memory of two gigabytes expects the tab to hold no more; so in a browser the run's memory
(`machineMemory`, by default `memorySize`) bounds everything the run holds, not each process's
address space. Windows' processes share the machine's RAM page by page and page what does not fit;
here nothing can be paged (a touched wasm page is the tab's for good), so the budget counts what
can be held and refuses what would pass it. The guest's memories count as the engine holds them:
at their whole length in JavaScriptCore, where a grow made every grown page resident; by what the
guest was given elsewhere (its heap's reach, its commits, its images, its stacks), as Windows
counts commit and not address space, a memory kept for the next process at what its process left
in it. The engine's own counts as measured costs: the tab
before any program, each process, each executor's worker, the executors' shared arena. The
translator's modules count by their wasm bytes weighed for what holding them costs (compiled code,
the engine's state beside them), and its shared translations at a ceiling sized to the tab. A guest
allocation past the budget is refused, as an out-of-memory machine's is; translations past it let
their coldest modules go, as a cache; an executor past it is not opened; a process with no room to
start fails at once with STATUS_NO_MEMORY, as CreateProcess does at the commit limit, where
Windows would page. Each process holds its part on a holder of its own, given back
whole by whoever started it once it is gone, however it ended, as Windows takes back a process's
memory at its exit. Outside a browser there is no tab, and no budget unless one is named; the
tab's own cost is not counted there. *2026-11-13.* The budget is Cellar's account, the run's
cache's segments one kind of it (at most `cache.budget`): an allocation that does not fit has the
cache let its cold bodies go first, and is refused only where that makes no room, said as a loss.
*2026-11-28.* Split in two by the owner's ruling of 2026-12-03 (A243, three memories, below): the
machine's account holds only what lies in the guest's memory; the engine's parts and the
translations are the tab's.

**A244. GL_CLAMP clamps to the edge, as GL_CLAMP_TO_EDGE does,** said when a texture or a
sampler is given it: GL_CLAMP clamps a coordinate to [0, 1], so a linear filter at the edge takes
half its weight from the border (the border colour, for an image without border texels). WebGPU
has no border to address, and the device and the processor both sample GL_CLAMP as
GL_CLAMP_TO_EDGE, so the two paths agree; the difference from GL is the outer half texel of a
linearly filtered texture, which keeps the edge texel here where GL fades it toward the border
colour. Emulating it is the coordinate test in every shader that A186 would need. *2026-11-13.*

**A245. What the tab's budget counts for the engine's own parts, and from what.** The costs the
budget charges for what it cannot measure from inside (`machineMemory`, A243), and where each
comes from. The tab before any program (`RUN_ENGINE_BYTES`, 384 MiB): Chrome 156's renderer with
an idle program, one executor, a fake GPU, 357 MiB (8 executors: 425 MiB, so about 10 MiB an
idle executor's worker: `EXECUTOR_BYTES`, 12 MiB, given back when an executor idle for
`EXECUTOR_IDLE_MS` is closed). A process's own state (`PROCESS_ENGINE_BYTES`,
32 MiB), its first executor's tables (`PROCESS_TABLES_BYTES`, 64 MiB, their size, not what is
touched of them) and a translated module's weight (`TRANSLATION_WEIGHT`, 4: its compiled code, the
engine's metadata and the translator's records beside its wasm bytes) are not measured apart: on
the .NET Framework 4 setup in Chrome with a budget of 2 GiB they held the renderer at 1.5 GB
steady, with one sample of 2.1 GB (garbage the JavaScript heaps had not collected). The tab's own
cost is counted only in a browser. *2026-11-13.* Measured again on the .NET Framework 4.8's setup
(Chrome 156, Windows, one core, 1 GiB a process, a budget of 3 GiB), with five processes standing
for ten minutes (the setup, its Setup.exe, ngen and two mscorsvw): the renderer held 6.2 GB
private, flat, against an account of 3.1 GB (guest 1.36, engine 0.54, translation 1.16). Chrome's
own dump (memory-infra) put 2.02 GB in array buffers, which the guest and engine kinds cover, 0.92
GB in the workers' JavaScript heaps, 0.50 GB in malloc, 0.15 GB in Blink, and 2.49 GB in no
allocator it lists - the compiled modules' code. Past the idle tab's 357 MiB that is 3.7 GB for
the 266 MB of module bytes the translation kind charged, so a byte of a module costs 14, not 4
(`TRANSLATION_WEIGHT`). *2026-11-15.* Since the owner's ruling of 2026-12-03 these costs are
charged to the tab's account (`tabMemory`), not the machine's (A243, three memories, below).
*2026-12-22:* the 14 was all the tab had grown by, divided by the module bytes: it charged every
other cost to the translation too. Measured by part, a byte of wasm held costs 5:

| part | bytes a byte of wasm | measured |
| --- | --- | --- |
| the engine's copy of the bytes and its records | 1.15 | headless Chromium, private memory of the renderer, 3 runs |
| the module itself, 16 KiB each | 0.1 | the same, at 170 KB a module |
| compiled code | 1.3-2.5 | node 24, executable pages after 400 iterations of `load` and `lua`, 32 and 64 bits, 2 runs each |
| records of the regions, and what else the JavaScript heap grew by | 0.9-2.3 | the same runs, after a collection |

Together 3.5 to 6. Doom 3 agrees: 162 MB of wasm held where V8's heaps, malloc and code together
were about 660 MB, 4.1 a byte at most.
*2026-12-24:* measured in two programs as they play, Doom 3 (32-bit, one executor, Linux) and
Crysis (one executor and two, on another machine), one run each reading, a byte costs 4:

| part | bytes a byte of wasm | measured |
| --- | --- | --- |
| compiled code | 1.7-2.0 | executable pages past V8's code space: Doom 3 2.0 (150 MB for 75, Chromium 158), Crysis 1.69 (509 for 301) and 1.99 (828 for 417) |
| V8's copy of the bytes | 1.05 | Doom 3, malloc by site, sampled (Electron 45.8.1) |
| branch hints 0.14, records of compiled code 0.11, the rest of wasm's malloc 0.09 | 0.34 | the same |
| the translator's records on the JavaScript heap | 0.1 | Doom 3, a snapshot of the engine's worker collected: some 9 of its 64 MB, for 90 MB held |

Together 3.2 to 3.5, rounded up: too low a figure lets a phone's tab run over. The wasm held in
Crysis is its account's charge divided by the 5 it was weighed with. There all of malloc is 1.8 to
1.9 a byte, a bound and not a part: of 551 MB collected on one executor the 1.39 above explains
418. The collected heaps, 214 and 269 MB, are likewise a bound, the engine's own code and objects
among them. Safari's engine is not measured.

**A246. lodctr and unlodctr succeed and register nothing.** Windows keeps performance counters in
Perflib, which `lodctr.exe` fills from a program's counter definitions and `unlodctr.exe` empties;
the engine answers no Perflib data, so there is nothing to register them with. Setups call them
from custom actions (the .NET Framework 4.8's for a dozen counter sets); a missing program failed
each with 0x80070002, the setup ended with code 2 though all it installs was in place, and its
self-extractor left the folder it unpacked into. Both programs are the engine's own and answer 0.
*2026-11-14.*

**A247. Windows 7 and 10 carry the engine's `mscoree.dll`, which forwards to the installed
`mscoreei.dll`; XP carries none.** On Windows 7 and later the .NET shim is part of the system, and
the .NET Framework 4's setup installs only the shim's implementation, `mscoreei.dll`, beside its
runtime: the 4.8 setup found no `system32\mscoree.dll`, and its `ngen` stopped on an unanswered
`mscoree.dll!CorGetSvc`. There the engine provides the shim, with no runtime in it: each export
Windows' mscoree has and mscoreei has too is that export of
`<InstallRoot>v4.0.30319\mscoreei.dll` (InstallRoot from `HKLM\SOFTWARE\Microsoft\.NETFramework`,
which these machines now furnish as `C:\WINDOWS\Microsoft.NET\Framework\`), loaded on the first call
that needs it and jumped to with the caller's frame as it came; after that first call none crosses
into the host. Its file version is the system's (A31), past the 4.0.31106.0 the 4.8 setup asks for.
Without mscoreei, each export answers what it documents for a runtime that cannot be loaded
(`CLR_E_SHIM_RUNTIMELOAD`, `CLASS_E_CLASSNOTAVAILABLE` from `DllGetClassObject`, FALSE from the
strong-name calls and `_CorDllMain`); `_CorExeMain` and `_CorExeMain2` end the process with
`STATUS_DLL_NOT_FOUND` and say it as a loss, with no box, where Windows asks in one for the
Framework to be installed. The exports with no published signature (`InitErrors`, the `ND_*`
helpers, `CorGetSvc` and the like) cannot be answered without knowing what to take off the stack,
so without mscoreei they end the process the same way; `GetCLRMetaHost`, the one name mscoreei
lacks with no published signature, is left out. The exports keep Windows' numbers, and the two it
exports by number alone are as there: 24 is mscoreei's own 24 (named `#24` here, as the engine's
tables name every export), 142 kernel32's `GetVersionExW`; clr.dll asks for both by number and
calls them unchecked.
`_CorValidateImage` answers S_OK and changes no entry point, which this engine's loader does not
ask for. A 64-bit process gets none of these exports yet: Framework64's shim is not forwarded to. XP has no shim of its own, and a Framework's
setup there installs its own `mscoree.dll` (an XP bottle with 4.0 runs on that file), which the
engine leaves alone; a shim of the engine's there would also stand in front of a CLR 2-only install's
file, which mscoreei cannot serve. *2026-11-14.*

**A247 revisited: on XP the engine's shim stands in for a Framework 4 that came without its own
`mscoree.dll`.** A .NET Framework 4.8 layer built on Windows 7 brings no `system32\mscoree.dll`
and no `InstallRoot` (both are 7's own), so an XP bottle on it had no shim: the loader bound the
managed program's `_CorExeMain` to nothing and it faulted at its first instruction. Where the volume
holds `<InstallRoot>v4.0.30319\mscoreei.dll` (InstallRoot as the registry names it, else
`C:\WINDOWS\Microsoft.NET\Framework\`) and no `system32\mscoree.dll`, the engine's shim stands
in on XP too, and the machine furnishes `InstallRoot` where nothing set it; it is decided once the
bottle's files and registry are down, before the first library is placed. The earlier objection -
an XP 2.0 or 3.5 setup would keep the stand-in, newer than its own, and CLR 2 programs would reach a
shim serving only CLR 4 - does not hold where mscoreei is there: mscoreei is the shim's whole
implementation for every runtime it finds, the one 8 and later start CLR 2 programs through, and an
XP machine that got 4.x first keeps 4.x's `mscoree.dll` the same way. Without a Framework 4 on the
volume, XP has no shim of the engine's, and a Framework's own `mscoree.dll` is never stood in front
of. *2026-11-14.*

**A248. A page reads back the protection it was given; only PAGE_NOACCESS and PAGE_GUARD are
enforced.**
`VirtualQuery` answers each page of a `VirtualAlloc` reservation with the protection its last
commit or `VirtualProtect` gave it, its run split where that changes, and `AllocationProtect` the
reservation's own; `VirtualProtect` hands back the page's real old protection, and refuses a range
that reaches an uncommitted page (`ERROR_INVALID_ADDRESS`), a protection that is no single base
one with at most `PAGE_GUARD`/`PAGE_NOCACHE`/`PAGE_WRITECOMBINE`, and copy-on-write, which private
memory cannot have (`ERROR_INVALID_PARAMETER`), as Windows does (Wine's kernel32:virtual). A
thread's stack is an allocation of its own, `PAGE_READWRITE`, wherever it lies. A heap's pages read
`PAGE_READWRITE` till `VirtualProtect` gives them another, and what lies there runs all the same: a
32-bit program made before data execution prevention makes code in its heap and never asks. A
loaded image, and a view of a `SEC_IMAGE` section, answers as Windows maps one: `MEM_IMAGE` from its base, allocated
`PAGE_EXECUTE_WRITECOPY`, its headers `PAGE_READONLY`, each section by its characteristics (a
writable one copy-on-write unless shared), a page no section covers `PAGE_NOACCESS`, read from the
image's own headers as it is mapped (what a packer writes over them later changes no page);
`VirtualProtect` of its pages is kept and handed back, a section view's
writable protection kept as its copy-on-write form. A view's copy-on-write page reads
`PAGE_READWRITE` (`PAGE_EXECUTE_READWRITE`) once it is written, as on Windows: the view is
watched from its first such page by the engine's page marks, which every store tests anyway, and
the write is found where a protection is read; a loaded image's own pages the same way, watched
from when the loader has mapped and bound it (its own writes before that are its making, as
Windows' loader's are). Where the engine cannot tell writes (no write watch), the page still reads
its copy-on-write protection. It is so in a 64-bit process too since 2027-01-01. What a
program can tell apart only by faulting is not reproduced: a closed page faults where the processor
can close it, and so does a `PAGE_GUARD` page until its first touch, which takes the guard away
and is a stack's growth inside the thread's stack reservation and `STATUS_GUARD_PAGE_VIOLATION`
elsewhere; but a write to `PAGE_READONLY` memory or a jump into `PAGE_READWRITE` memory goes on,
since the translator keeps no per-page write or execute permission and a check on every store
would cost every program its speed. A program that relies on
one of those faults is the case that reopens this.
*2026-11-14.*

**A249. The .NET Framework 4's setup a program starts is the engine's own, and succeeds whether
or not the Framework's layer is there.** A bottle carries the .NET Framework only as a layer under
it, built once per machine width and shared by every bottle (`roadmap/dotnet-layer.md`), never as a
copy each installation makes. A setup of 4.0 to 4.8, offline or web - known by its version block,
Microsoft's, described as `Microsoft .NET Framework 4[.n] [Client Profile] Setup` - is run in
place of the file a program starts (`programs/netfx.js`, as `DXSETUP` is). Where the machine has
no Framework 4 it asks the embedder for the layer (`layer-needed`: `dotnet48-x86`, or
`dotnet48-amd64` on a 64-bit machine), and either way it exits 0 with no window and no restart:
the installer that chained it goes on, as on a machine that had the Framework already. A failure
would stop that installer at a runtime the bottle has from its next start; what the installation
itself runs on .NET before then finds no Framework, as on a machine without one. A setup run as
the session's first program is the file itself: that is how the layer is built. A managed program
on a volume with no Framework that runs it asks for the same layer, and goes on as it would
without one. *2026-11-15.*

**A250. A menu nests at most sixteen deep.** Windows refuses a submenu that would make a menu tree
too deep, and documents no number for it; Wine's menu test only checks that some limit below a
hundred exists, and that the refusal leaves the last error alone. The engine refuses a submenu whose
own tree is already sixteen menus deep - the depth past which it already reads a menu resource as
damaged, so a live menu and a loaded one have one limit - and a submenu that holds the menu it is
put under, which would make the tree a cycle, through AppendMenu, InsertMenu and ModifyMenu.
Revisit if a program is found that builds a deeper menu. *2026-11-15.*

**A251. A connection between two sockets here holds 64 KiB a side: SO_SNDBUF and SO_RCVBUF read
65536 until a program sets them.** A stream between sockets of this runtime holds the sender's
send buffer and the receiver's receive buffer of bytes not yet read; a send past that hands over
what fits, and one into a full connection is WSAEWOULDBLOCK on a non-blocking socket (and arms
FD_WRITE again) or waits on a blocking or overlapped one until the reader makes room, as Windows'
TCP does. The size is the one `getsockopt` answers on Windows 7 and later; Windows tunes its real
window on the fly, which no program can see but through how much one send takes. A queue that took
every byte let a loop of non-blocking sends - Wine's ws2_32:afd, a game feeding a slow peer - grow
the process by hundreds of megabytes a second until the kernel ended it. A stream to the relay is
not held here: its frames go to the transport as they are sent. *2026-11-15.*

**A252. A filter registration lives as long as the process.** Windows keeps what
IFilterMapper2::RegisterFilter and IFilterMapper::RegisterFilter register in the registry: the
filter's FilterData under its category's Instance key, and the first mapper's under HKCR\Filter and
the class's key. Here one store per process (`devenum/devenum.js`) holds them: both mappers and the
system device enumerator read it, so a filter registered either way is enumerated either way and
binds through its class, as on Windows, but a registration made by one run is not seen by the next.
A program registers its filters from DllRegisterServer, which an installer calls once, so a filter it
expects to find later through the mapper is not found; nothing builds a graph from registered filters
yet (`quartz/graph.js` renders through the media layer), so nothing the engine does depends on it.
The system's own filters and the devices devenum lists itself (the audio renderers, each installed
video compressor as an `@device:cm:` moniker) are written into the same store when quartz starts, so
they are enumerated in their categories and their monikers' property bags answer FilterData; a
program that opens `CLSID\{category}\Instance` in the registry itself finds nothing there. This stands
until the registry's FilterData is written and read. *2026-11-15.*

**A253. GetCharWidthFloat answers a sixteenth of a character's width.** Its documentation says
the widths are in logical units, as GetCharWidth32's and GetCharABCWidthsFloat's are; Windows
answers GetCharWidth32's width divided by sixteen, and Wine's gdi32 font test holds every face to
that (`get_char_width_proc`: `i / 16.0f == f`). A program that ran on Windows read the sixteenth,
so the engine answers it; GetCharABCWidthsFloat keeps the whole width, as Windows' does.
*2026-11-15.*

**A254. A face's VDMX is read only from a record for the Windows ANSI set.** The OpenType
specification gives a VDMX ratio record's bCharSet as 0 for every glyph and 1 for the Windows ANSI
subset, and says nothing of one being preferred. Windows measures a TrueType face by the record
for the ANSI set and passes over one for every glyph, in both versions of the table: Wine's gdi32
font test (`test_height_selection_vdmx`) runs one face with each, and only the ANSI record changes
the heights Windows answers. A face added with only an every-glyph record measures by its em
square and OS/2 cell, as one with no VDMX does.
*2026-11-15.*

**A255. A function of the 2005 or the universal runtime that refuses an argument calls the
invalid-parameter handler, and with none set ends the process; msvcrt.dll answers EINVAL alone.**
As Windows' runtimes do: the handler a program set (`_set_invalid_parameter_handler`, and in the
universal runtime the thread's own from `_set_thread_local_invalid_parameter_handler`, asked first)
is called with the zeros a release runtime passes, and the function then answers its documented
failure - an empty handler is how games live with the check. With no handler the process ends as
`_invoke_watson` ends it, STATUS_INVALID_CRUNTIME_PARAMETER (0xC0000417). msvcrt.dll keeps no
handler, so its same functions answer EINVAL and go on. The refusal is found where every function
of the runtimes says it, the errno set to EINVAL during a call that came through MSVCR80's or
ucrtbase's export (`msvcrt/invalid-parameter.js`); the secure printers refuse a buffer too small
the same way with errno ERANGE, unless the count asks for the text cut (`_TRUNCATE`); a call one function of a runtime makes into
another belongs to the call the program made. The ending is loud on purpose: an error in the
journal names the function and its arguments, because a parameter Windows lets through and ours
refuses is a defect of our check, not something to stay quiet about. *2026-11-15, the secure
printers' ERANGE 2026-12-24.*

**A256. A static import of a library found nowhere and carried by no Windows ends the process at
its start with STATUS_DLL_NOT_FOUND; one Windows carries and the engine does not recreate lets it
start.** Windows creates the process and its loader ends it in the first thread, before any
DllMain or TLS callback, with 0xC0000135 as its exit code: CreateProcess succeeds and the parent
reads that code. A library Windows itself puts in system32 is never absent on Windows, so its
absence here is the engine's gap, not the program's: the program starts as before and fails
where it calls in. Which libraries Windows carries is knowledge, not code: Wine's list of the
libraries it recreates, less what is Wine's alone and the redistributable runtimes a program
brings itself (`tools/generators/windows-libraries.mjs`), with every `api-ms-win-` and
`ext-ms-win-` set. A delay-loaded library fails on its first call on Windows and is not refused
at the start. The refusal is said as `libraries-not-found`, an error. A library a later Windows first
carries (`loader/internal/libraries-since.js`: XAudio2 2.8 and XInput 1.4 from 8, XAudio2 2.9 and
Direct3D 12 from 10) is found nowhere on an earlier one. *2026-11-15, the later Windows 2026-11-17.*

**A257. comctl32 is two libraries of one implementation: system32's 5.82, and Common Controls 6
where a program's activation context holds that assembly.** As on Windows, the context decides at
binding, not the call: an import, `LoadLibrary` and `GetModuleHandle` of `comctl32.dll` under a
context that redirects the name to the engine's assembly (A57) get version 6's module, at the
assembly's WinSxS directory, and every other gets 5.82's. They differ in what is version 6's
alone: DllGetVersion (6.0.2600.2180 against 5.82.2900.5512), the exports Wine's misc test lists
as version 6's (5.82 has none of them), the classes RegisterClassNameW registers (version 6 adds
the user controls and SysLink), and CCM_GETVERSION (6, whatever is set; 5.82 keeps what is set
from 0 and refuses past 5). The assembly registers its classes under versioned names
(`6.0.2600.2180!Button`); user32 makes a window by the name the active context, then the process
default, redirects, and reports the plain name. A window of version 6's class answers as version 6
(`controlsVersion`): one control implementation, branching where the versions differ, not two
copies. *2026-11-15.*

**A258. A kernel driver does not load: StartService of one fails with ERROR_GEN_FAILURE, as a
driver whose DriverEntry answered STATUS_UNSUCCESSFUL.** No code runs in a kernel here, so a
driver a program installs (a hardware monitor's, a scanner's) cannot do what it is for; started
as a process, its image ran as a program and the program believed its driver was there. Its
service key is still created and kept, and the program goes on as it does on a machine where its
driver will not load. The refusal is said as a divergence. *2026-11-16.*

**A259. The Steam client is this build's own, standing as Valve's file stands: its headers, and
its image base, linked for ASLR as it is.** A program's calls into `steamclient.dll`
are answered by this build's implementation, from the person's own Steam sign-in alone: an app is
owned, subscribed or installed only when the account's licences grant it, and an ownership ticket
is the one Steam signed. A DRM wrapper around a Steam game reads the client's file in Steam's
folder and compares it with the module it loaded; the module carries that file's headers and is
placed at the base the file names, as Proton keeps Valve's own client where it belongs. Both of
Valve's client files are linked for ASLR (DllCharacteristics 0x140 and 0x160), which lets Windows
move a DLL but does not ask it to; placed at the next free base like any other image linked so
(the mapping layer's rule), the module was refused by the wrapper with status 3, so the client is
the one image kept at its base regardless. The wrapper itself runs as it is:
nothing of it is patched, and nothing is answered that the account does not hold. A base that is
not free is said as a divergence and the module goes where the others are. *2026-11-17.*

**A260. AssocIsDangerous answers from a fixed list of file types, not from each type's EditFlags.**
Windows calls a type dangerous when its HKEY_CLASSES_ROOT entry carries FTA_AlwaysUnsafe or it is one
of the kinds shlwapi itself counts unsafe. A bottle's classes are rarely registered as an installed
Windows has them, so the per-type flags would answer "safe" for what is not; the engine answers TRUE
for the programs, scripts, shortcuts and installers (exe, com, bat, cmd, pif, scr, js, vbs, wsf, hta,
msi, lnk, reg and the like - `shlwapi/registry.js` lists them) and FALSE for every other type.
*2026-11-17.*

**A261. A session is a logon: its first process runs RunOnce before the program, in itself.**
Explorer runs `Software\Microsoft\Windows\CurrentVersion\RunOnce` under HKEY_LOCAL_MACHINE and
then HKEY_CURRENT_USER at a logon, each command its own process, waited for, by the values' names,
a value deleted before its command runs, or after it succeeds for a name starting with `!`. Here
a session is the logon, and its first process's start calls the pass before any library is
attached (`programs/runonce.js`); a process the session starts later does not. The commands are
run by the system programs this engine provides, in the first process and on its thread, each
with its own command line, rather than as processes of their own: what they do is what their
exports do there, and regsvr32's library is loaded and freed before the program's first
instruction. A command naming any other program is not run, said. A regsvr32 command whose
library is of the other width than the first process (an install leaves both system32's and
SysWOW64's) is not run either, said, and its value stays for a session whose first process has
that width - Windows' 64-bit regsvr32 starts the 32-bit one for it instead, and nothing here
starts a process for the pass. It is where an install that
runs no guest code leaves a COM server's registration (A67, and DirectX's setup): the library's
own DllRegisterServer writes what it writes. Revisit when a setup is found that leaves another
program in RunOnce, or a registration that must run in a process of its own. *2026-11-17.*
On a 64-bit Windows the machine's key is read in both views, a command's system32 being the
folder its writer's width has. *2026-12-23.*

**A262. IsOS answers OS_NT4ORGREATER and OS_XPORGREATER yes on Windows XP and no from Vista on.**
The documentation today has both "Always returns FALSE"; it does not say from which Windows, and
XP's own documentation of the time described them as the versions they name. Wine's tests do not
ask. OS_HOME is always no, OS_WIN2000PRO answers as OS_PROFESSIONAL, which the documentation
sends it to. *2026-11-17.*

**A263. GDI+ and WIC write BMP, PNG, JPEG, GIF and TIFF, not with the bytes of Windows' own
encoders.** One code writes them for both (`windowscodecs/encode.js`, `png.js`, `jpeg.js`, `gif.js`,
`tiff.js`). A PNG's rows are filtered and compressed by our own deflate, which looks for a repeat in
four places: within a tenth of zlib's usual size, for two fifths of the time that looking in 24
takes. BMP keeps an indexed, 24 or 32-bit image's depth and writes the rest as 32 bits. A JPEG is
baseline with T.81's example tables. A TIFF is in one strip, by LZW where no compression is asked.
GDI+ saves a GIF of an image with no palette by the nearest colours of its halftone one, with no
dithering. *2026-11-17, JPEG, GIF, TIFF, WIC and the compression 2027-01-02.*

**A264. Temporary: DirectSound's standard effects keep their parameters and pass the sound through
unchanged.** SetFX makes each effect a buffer names through COM, gives it the buffer's format in
and out, tells it of a discontinuity at every Play and runs it in place over what the buffer
holds, so a program's own DMO is heard as Windows plays it; the nine standard effects (gargle,
chorus, flanger, echo, distortion, compressor, parametric equalizer, I3DL2 and Waves reverb) are
those classes, with every parameter, range, preset and quality Windows answers, and their
Process changes nothing, said once an effect. An effect runs over a span when the program
unlocks it and over the whole buffer at Play, rather than as the play cursor reaches each part,
so an effect with a tail (an echo, a reverb) would hear the buffer in the order it was written.
Removed when the standard effects process sound, which is when this order matters too.
*2026-11-18.*

**A265. An audio endpoint's volume runs from -65.25 dB to 0 dB in steps of 0.75 dB, and its scalar
is the amplitude a level gives.** IAudioEndpointVolume leaves the range and the curve between a
level and its normalized scalar to the endpoint ("a nonlinear, audio-tapered curve"); these are a
common HD Audio codec's speakers. The scalar is 10^(dB/20), 0 at the floor and 1 at 0 dB, and it
is the gain every stream to the endpoint plays at, times its session's and its own.
*2026-11-18.*

**A266. Temporary: an outline system face with no font file here advances at any size by its
hinted widths at one size, scaled.** Tahoma's and Microsoft Sans Serif's widths are known only at
the 11-pixel em of an 8-point dialog (their `hdmx`); at another em each ANSI character's advance is
that width times the em over 11, rounded, as GDI rounds a TrueType advance at its pixel size. A
hinted width carries its own rounding, so a scaled one may be a pixel off Windows', where one
fixed pitch for every character - the estimate before - made a string of wide letters a third too
narrow. Where a font engine draws, its own widths answer. Removed when the engine carries these
faces' design widths (their `hmtx`). *2026-11-18.*

**A267. Temporary: a pager places its child when the program next takes its messages.** Windows'
pager recalculates its frame with SWP_FRAMECHANGED - WM_NCCALCSIZE, where it asks its parent
PGN_CALCSIZE, then WM_WINDOWPOSCHANGED though nothing moved - and moves its child with SetWindowPos,
which sends the child WM_CHILDACTIVATE (Wine's pager test, set_child_seq). A control here moves a
window only through the window manager's MoveWindow (`ControlHost.move`), which says neither; the
child moved at once hears its messages out of Windows' order. So PGM_SETCHILD, PGM_SETPOS and
PGM_RECALCSIZE recalculate the frame at once and post the pager its own PGM_PLACECHILD, which puts
the child in place from the message loop. Removed when `ControlHost` moves a window with
SetWindowPos's flags: the child is then placed at once, inside the message that asked.
*2026-11-18.*
*Removed 2026-11-18:* `ControlHost.place` is SetWindowPos with its flags and the caller's thread;
the pager recalculates its frame with SWP_FRAMECHANGED and places its child at once, which hears
WM_CHILDACTIVATE, inside the message that asked. No PGM_PLACECHILD is posted.

**A269. GetStringType's second and third types come from the Unicode properties the platform knows.**
Windows answers CT_CTYPE2 (the bidirectional class) and CT_CTYPE3 (marks, symbols, kana, width,
ideographs, kashida, surrogates) from a table of its own that its documentation does not list. A
RegExp knows the categories, scripts, Diacritic, Ideographic and Alphabetic but not the Bidi_Class
or the East Asian width, so `kernel32/string-types.js` derives them: right to left for the Hebrew,
Arabic, Syriac, Thaana and N'Ko scripts, the numbers and separators of the bidirectional algorithm
by their characters, half width for ASCII and the half-width forms, full width for the full-width
forms, kana and CJK; C3_VOWELMARK and C3_LEXICAL are never set. CT_CTYPE1 follows the category as
Windows' table does, with the departures the conformance tests pin written as exceptions. Revisit
when a program is found switching on a CT_CTYPE2 or CT_CTYPE3 bit this answers otherwise. *2026-11-18.*

**A270. The volume is 33.5 GiB with 25.5 GiB free, each size chosen to survive a 32-bit product.**
Nothing behind drive C: has a size of its own, so the engine names one. GetDiskFreeSpace answers the
whole volume, as Windows NT does (its product is never less than GetDiskFreeSpaceEx's total), and a
program of the Windows 9x era multiplies its four figures in 32 bits: a size that is a whole number
of 4 GiB wraps to zero and reads as a full disk, one 2 GiB past it to a negative number. Each size is
therefore 1.5 GiB past a multiple of 4 GiB (`kernel32/drives.js`), so the wrapped product, signed or
not, is still room to install in. Revisit when a bottle carries a quota of its own to report.
*2026-11-18.*

**A271. The two BaseNamedObjects directories are one set of names.** On Windows a program's Win32
names live in its session's `\Sessions\1\BaseNamedObjects` and `Global\` names in the shared
`\BaseNamedObjects`, two directories with names of their own. The object namespace
(`kernel32/object-namespace.js`) has both directories and the links between them (Global, Local,
Session, `\Sessions\BNOLINKS`), but keeps the names of either under the name alone, as kernel32
always kept Win32 names: an object made in one is found through the other, and kernel32's
`Global\X`, `Local\X` and `Session\1\X` are the one name `X`. Every program here runs
in the one interactive session, so a name a service in session 0 and a program in session 1 would
each have to themselves does not arise. Revisit when a bottle runs a service in a session of its
own. *2026-11-18.*

**A272. A heap is not a reservation of its own: every heap's blocks come from the process's arena.**
On Windows each heap is a reservation, 64 KiB with a page committed when it is made with no initial
size, that grows by further segments of 1 MiB doubling to 16 MiB, and VirtualQuery and HeapWalk show
that layout. Here every heap hands out blocks from the one arena the process's allocations share, its
small blocks from slabs the guest takes and gives back without a crossing (`kernel32/guest-heap.js`),
so a heap's own memory is its control block and its blocks. HeapWalk therefore answers the heap as a
region (the control block, its committed size the blocks' total) and each busy block by address, with
no free block or uncommitted range of the heap's own; VirtualQuery on a heap answers the arena's
region. Wine's heap test measures segment sizes and walk entries against the Windows layout and
fails on them. Revisit when a program is found reading a heap's segments, by VirtualQuery or by
HeapWalk's free and uncommitted entries. *2026-11-18.*

**A273. A pipe made with a buffer size of 0 holds 4096 bytes that way.**
CreateNamedPipe's buffer sizes are advisory: Windows documents that it reserves the system
default, the system minimum or the size asked rounded up, and does not say which of these a 0
gets; CreatePipe documents 0 as the default size, and its test records 4096. A write waits until
what is queued fits the size (`kernel32/pipes.js`), so the choice is observable: taken literally, a
0 would hold every write until the reader takes it, and a parent that waits for its child to exit
before reading a short message it wrote would wait for ever. So a 0 is the default, 4096, the size
an anonymous pipe has; GetNamedPipeInfo still answers the 0 that was asked. Revisit when a
measurement on Windows shows what a 0 holds. *2026-11-19.*

**A274. Address space outside the process's arena answers MEM_RESERVE, never MEM_FREE.** On
Windows any page no allocation holds is free and VirtualQuery answers MEM_FREE. Here a process's
memory is one arena the engine reserves at its start, with the system libraries and the program's
own image placed where the machine keeps them: a free page inside the arena answers MEM_FREE as on
Windows, but a page outside it that no image or region holds, such as the page just after a loaded
image beyond the arena's end, answers MEM_RESERVE, since nothing may be placed there
(`kernel32/heap.js`, the query's last case). A program that asks for MEM_FREE before placing
something at a fixed address there is told the place is taken where Windows says it is open (Wine's
loader.c 945-950). Revisit if the engine can place memory outside the arena. *2026-11-19.*

**A276. The NTFS volume says it keeps no object ids, and was made at the start of the DOS calendar.**
FileFsVolumeInformation on NTFS answers SupportsObjects 1 and the volume's creation time. The volume
here keeps no object ids (FSCTL_CREATE_OR_GET_OBJECT_ID and its kin are not answered), so it says
SupportsObjects 0, as its FILE_FS_ATTRIBUTE_INFORMATION flags already leave FILE_SUPPORTS_OBJECT_IDS
out: a program that looked would otherwise ask for what is not there (Wine's ntdll file.c 4899 fails
by this). Nothing here has a date of its own, so the volume was made on 1 January 1980, the date the
files found on the drive carry, no younger than anything on it (`kernel32/drives.js`). Revisit when
the volume keeps object ids. *2026-11-19.*

*Checked 2026-12-23:* Wine's test expects SupportsObjects 1 and still fails here. Answering it
means the ids themselves: the five FSCTL_*_OBJECT_ID controls, an id kept with the file in the
session, and an open by it.

**A277. A program's plain loads and stores keep no x86 order between executors on a host that
reorders them (arm64).** x86 is TSO: one thread's stores are seen by another in the order made, and
programs hand data over with plain movs - a spinlock let go with `mov [lock], 0`, a `volatile` flag
after the data it guards. Wasm's plain accesses to shared memory have no such order, and an arm64
host reorders them; a translated program on several executors there may see a flag before the data.
The engine's own routines and every `lock`-prefixed or `xchg` access of the program are atomics and
keep their order (`check-lock-release`). Turning every integer access into an atomic (the removed
`ordered` variant) cost 13 % of machine code on arm64, and no program was found to need it: the
flicker it was made for in Call of Duty 4 was a thread's missing static TLS. So nothing is done
until a program shows the bug: what it looks like is rare corruption - a worker reading garbage
through a pointer it was handed, a stray triangle, a click - only on an arm64 host with several
executors, never with one executor or on x86. kernel32/sleep-zero.itest.js hands a token with plain
movs and runs on one executor only on such a host.
*2026-11-18, the owner's ruling.*

**A278. A 64-bit handler's `size_t` / `SIZE_T` result is sign-extended into RAX.** Handlers answer
in dwords, and the C runtime's sizes carry their errors as `(size_t)-1` and `(size_t)-2` (mbrtowc's
INCOMPLETE, wcstombs' failure): only a sign-extension makes those the quadword a 64-bit caller
compares against. So a size is no address to the bridge (`resultOf`,
`system/signature.js`). The cost: a host size of 2 GiB or more comes back wrong unless its
handler answers a quadword. Pointer-sized integers (`ULONG_PTR`, `UINT_PTR`, `DWORD_PTR`,
`uintptr_t`, `WPARAM`) are decided by meaning: GetClassLongPtr's value may be an address and is
declared one. A function that has guest code is the exception, because its code answers too: its
handler leaves RAX as its x86-64 does for the type its source declares (`@returns {u32}` by zeros,
`{i32}` by its sign, `{ptr}` whole; `guestExport` hands the bridge that type), so that a caller
cannot tell which of the two answered. A size whose errors are `(size_t)-1` is declared `i32` there.
*2026-11-18; the guest-code exception 2026-11-19.*

**A279. A locked access across two aligned quadwords (a split lock), and `lock cmpxchg16b`, are
made holding one lock word of the process, not as one atomic access.** A `lock`-prefixed
read-modify-write or an `xchg` with memory is one wasm atomic on an address aligned to its width,
and a compare-and-swap of the aligned quadword holding it where it lies across its own alignment
inside one. Across two quadwords, and for the sixteen bytes of `cmpxchg16b`, no wasm atomic covers
the access: with several executors it is a plain read, compare and write made while holding a word
every executor spins for (`layout.lockWord`; `lockHeld` in `emit/locked.js`, `BlockMemory.held` in the
interpreters). So such accesses are indivisible against each other - the only writers a program has
at an address it locks that way, a lock-free list's counted head among them - and a plain reader
sees what it would on hardware, either half old or new. Not excluded: an aligned locked access of
another width on part of the same bytes at the same instant, which hardware's bus lock would keep
out; no program was found to mix the two on one address. The wasm interpreter tier leaves every
locked instruction of a process on several executors to the JavaScript one.
*2026-11-19.*

**A280. A system module is made when it is first loaded, at a span fixed at the start.**
Windows maps a DLL when something loads it; every one of ours was written into every process at
the start (12.9 MiB of 157 modules, for a program that imports kernel32 alone), and a setup that
runs dozens of processes paid that each time. Now each module's span is held at the start, and
its code is loaded, its exports made and its bytes written when it is first marked loaded or first
hands out an address (`addressOf`): an address taken early is the one that works later (the reason
everything was written at once), and code translated in one process calls the same addresses in
the next. Laid out on demand instead, the bases would follow each program's load order: a warm
translation store measured on wine-d3d9's device test kept 286 of its regions with every module
moved 64 KiB, against 357 in place, its misses 97 against 8. Until made, a module's span is a
reserved region nothing else is given.
A library's code is a part of its own, which only whoever may wait brings: the start for what is
imported, `LoadLibrary`, `CoCreateInstance`. LoadLibrary of one of ours may therefore answer after
other threads ran, as it always could for a file. What one library's functions call in another in
the middle of a call is declared (`needs` in win32's `library-code.js`) and brought with it, and
check-library-needs.mjs fails on a reference not declared: a run is not the first to find one.
Code that does not come is a failed load and a loss, never a library without its functions.
*2026-11-19; made and its code loaded on demand 2026-12-21.*

**A281. The engine's libraries, their routines and stubs have the same places in every process.**
For a translation made in one process to be taken in another the addresses must agree. They were
laid out by the first process of a runtime, which made every library to do it - ~20 MB of heap and
~50 MB of a node process's memory for a program that loads two - and kept for the next; a process
in a worker of its own is its runtime's first. Now the places are written down: for each library
and width, 64 KiB granules of the modules' window, 4 KiB pages of the engine's span for what its
exports take for themselves (`engineCode.within`) and slots of the stub table (`thunks.js`
`within`), each the most any Windows version needs (`process/library-sizes.js`, written by the
build, which makes every library on every version to measure it). No table a version: an address
must not hang on the configuration. A library past its place is refused, naming it.
What several libraries share and whichever comes first makes has a place of its own when code
holds its address (the C runtimes' heap routines, `sharedPart`); what the C runtimes publish of the
program's - its environment, its command line - is as large as the program makes it and goes past
every place, at an address that may differ: it is data a program reaches through a pointer.
library-layout.itest.js makes every library in one order and in the other, at both widths, and
compares their images but for the writable data.
The tables are made when first read (`win32/lazy-libraries.js`): what one library takes from
another is a patch applied when it is made. A COM class's server is made when the class is first
not found, by the classes its code names (`classes`), as Windows loads a server only then; one that
registers other classes than it names is refused as it is made. A block of the engine's span reads
as zeroes, as a heap block does (the clock's last answer read from a gone process's memory held a
new one's performance counter still for as long as the gone one had lived).
*2026-11-20; the places written down 2026-12-21.*

**A283. A Direct3D 10/11 depth buffer read as floats is read through an r32float copy of it.**
A shader resource view of one channel over a depth buffer (R32_FLOAT over D32, R24_UNORM_X8 over
D24S8, R16_UNORM over D16) is sampled, filtered and loaded as any float texture; WebGPU binds a
depth texture only as a depth one and filters it only when it compares. Where the device filters
32-bit floats (`float32-filterable`), a draw or dispatch that reads such a view in any stage reads
an r32float twin of the texture, which a compute pass fills from the depth before the first read
after a write into it (`depthFloatOf` in d3d10/render.js): the values are Direct3D's, filtered as
Direct3D filters them, at the price of a second texture and a pass per write that is read. On a
device without the feature the vertex and pixel stages declare the slot as a depth texture and
read it at its nearest texel (said once); other stages, a multisampled depth buffer and the
stencil plane (X24_TYPELESS_G8_UINT) read an empty texture, said once.
*2026-11-21.*

**A284. A machine whose threads all wait moves its clock to the soonest deadline only while no
other process of the run is running.** The clock trails the host's by every slow turn (A21 caps a
turn's credit), and moving it to a deadline is bounded only by the host's clock, so a machine
alone catches up at once, which no one can observe. Beside another process it can be observed:
what a thread waits on may be the other's to set before the deadline. The .NET Framework 4.8's
ngen gives its compile worker thirty seconds to say it is up; its clock jumped those thirty
seconds in the 1.3 s of wall time after the worker started, and it killed the worker three times
and gave up ("Failed to synchronize with worker process because of timeout"). Such a wait is now
sat through in real time (`othersRunningWith` in kernel/module.js), which costs a waiter beside
another process the shortcut a lone machine keeps. *2026-11-21.*

**A285. A thread that pushes past its stack stops its process, seen a turn late.** Translated
code writes through esp without testing the page (cork's `looseStacks`), so a thread's stack has no
guard page a push can touch: a thread that ran out of stack pushed on through the stacks below it,
the gap under the pool and the process's copy of the engine's tables, and the engine's thread hung
in an entry hash the pushes had written over. The scheduler reads each thread's stack pointer before
its turn (`watchStack`). Off the thread's stack in no memory it may be a number the program keeps
in esp, which Windows does not look at: every store through esp is tested from then on, for the
process (`testStacks`), and a push there is an access violation with no stack to dispatch it on:
the process ends as one nothing handles the exception of. Below its stack in another thread's, or
in memory the guest may not write, the process stops at once on a `stack
overflow` fault, as Windows ends a process whose STATUS_STACK_OVERFLOW nothing handles: a program
whose esp is by chance such a number is stopped too. A stack the program made itself (a fiber's, in
memory it allocated) runs on. A turn reaches no further than the gap above the engine's tables for a
thread's stack in the pool; the main thread's stack, low in the space, is not covered, which wants
an esp floor in cork's back edges. The engine's entry hash is probed at most once round (`insert`),
so one written over fails with an error rather than holding the thread. Code flat over a run
compares esp with the thread's named stack wherever it is moved anywhere, and so do the wasm
interpreter and the host before translated code goes on: off it, in memory of the program's, every
store through esp is tested from then on, for the process, as one there may write over code or into a
closed page. A fiber's stack is named at the switch; a stack a program's own code switches to is not,
and such a program runs with its stores tested.
*2026-11-21; a number in esp 2026-12-24; esp in other memory 2026-12-25.*

**A286. A 32-bit machine can run over a 64-bit Windows's volume, saying it is a 32-bit Windows.**
No Windows does this: a 32-bit one has no SysWOW64 and no Wow6432Node. It is here so a bottle laid
out on a 64-bit machine, which holds both widths' runtimes, can start a game's 32-bit build when
the game picks its build by the system's width - a launcher that asks IsWow64Process starts its
64-bit build on any 64-bit Windows, and cork runs the 32-bit one faster. With `machine: 'x86'`
over `layout: 'amd64'` each process reaches the files and the registry through the view WOW64
would give a 32-bit process (System32 is SysWOW64, HKLM\SOFTWARE is under Wow6432Node, Program
Files is Program Files (x86)), so the 32-bit runtimes are where the program looks; what the system
says of itself is a 32-bit Windows's: IsWow64Process and IsWow64Process2 say no WOW64,
GetNativeSystemInfo the i386, GetSystemWow64Directory fails, redirection cannot be turned off, and
the environment has no PROCESSOR_ARCHITEW6432, ProgramFiles(x86) or ProgramW6432. A 64-bit image still starts there,
on a 64-bit machine of its own: refusing it as a 32-bit Windows does is not done yet. The launcher
runs a 64-bit bottle's 32-bit program this way unless the bottle's settings choose the 64-bit
build. *2026-11-22.*

**A287. The memory asked for is the program's RAM, a limit; its address space is Windows's.**
`memorySize` bounds what a process is given in all - images, stacks, the heap up to the highest
address it handed out - held in memory, and what is given past it lies in the page file, up to the
commit limit (A0, 2026-12-25; before, a gift past the RAM was refused); it is what
GlobalMemoryStatusEx calls physical memory. It no longer sizes the address space: a program gets
2 GiB, and one linked large-address-aware 4 GiB under WOW64 or 3 GiB on a 32-bit Windows, which is
taken as started with /3GB whatever its RAM (a launcher refuses its game without addresses past
2 GiB, and no RAM size says /3GB was not set). Two departures from Windows: the heap is counted by
its highest address, not by the pages committed, so a commit far above the rest counts the gap
(blocks are handed out from the bottom, where the two agree); and a memory that cannot grow (no
shared memory) is made whole, as large as the RAM, so its address space is cut to the RAM. A
browser counts each memory a thread holds by its length against that thread's heap limit, which is
why the memory follows what was given and not the address space. A 64-bit program given more
than 4 GiB runs in the 4 GiB layout, and one whose RAM is 2 GiB at most in a space (A288).
Chrome collects without end once a thread holds more than its limit (4 GiB in Chrome 157, 8 GiB in
153: `tools/read/wasm-memory-gc.mjs`). *2026-11-22, 2026-11-23, 2026-11-24, 2026-12-07.*

**A288. A 64-bit process's addresses past 4 GiB are its space's, Cellar's frames (`cpu.space`).**
Replaces the far chunks and the wide window (2026-11-24): a 64-bit Unity player reserves 512 MiB
at a time and commits a megabyte of each, and a memory64 window was as long as the space it
reserved, which a browser counts against a thread's limit. Where its RAM is 2 GiB at most
(`cpu.space`), a 64-bit process's space is 16 GiB (`LONG_SPACE`) over the run's memory: a frame is backed only
where a page of it is committed, every access takes its frame by its whole address, and a frame
table entry is Cellar's 4-byte one, a delta of the address's low half (the run's memory is a
memory32). Below 4 GiB the process is laid out as before; a reservation of 256 MiB or more, or one
the space below has no room left for, is placed past 4 GiB, lowest place first, though Windows
would place a small one bottom-up: the arena below is what every heap, stack and frame comes out of.
An image linked past 4 GiB without relocations lies at its own base, its block's code translated
by a runtime of its own. Accesses through rsp go untested only while the stack is below 4 GiB: a
stack moved past it tests them from then on. A heap's block, malloc's too, is always below 4 GiB,
because the host reads some by a dword: a size past it is refused as memory it does not have. A
reservation, a view and a copy between processes take theirs whole (`wholeSizes`). A 16 GiB space's tables take
29 MiB of the bottle (a 64 GiB one's 68 MiB, a 32-bit 2 GiB space's 16 MiB). A RAM past 4 GiB, a memory64 run's
(Cellar's 8-byte entries), is not read through yet: such a process runs in the 4 GiB layout.
Since 2026-12-23 what lies below 2 GiB has its home in the run's window as a 32-bit process's has
(`flatSpace`), found at a constant with no entry read; a region that keeps reaching past it, or a
frame off its home, reads the table as above, that region alone (`runMissed`).
*2026-11-24, 2026-12-07, 2026-12-22, 2026-12-23.*

**A289. Withdrawn 2026-12-07** (the wide window's RAM past 4 GiB, handed out once the space below
had no room): a 64-bit space hands out its addresses past 4 GiB the same way (A288). A handler
that takes a pointer past 4 GiB as its low dword would read and write 4 GiB below; the bridge
watches such a call's high halves and says one it was never read whole as a loss, once a function
(`watchCut`). *2026-11-24.*

**A290. The engine needs shared memory.** `createApp` refuses a page without `SharedArrayBuffer`
(one that is not cross-origin isolated) before anything is built, and says which headers turn it
on (`concurrency.js`); the `mode` option is refused as removed. It replaces the `compatible` mode,
which kept guest memory the engine thread's own and gave every mechanism a second form: the engine
mixer with its own ring posted to the worklet, the log read by asking the engine, the graphics
worker given a copy of every unlock, the run's cache and the executors refused, a run of several
processes falling back to one. Those forms were the copies and private heaps the memory work
removes, and every one of them needed a gate of its own. One mechanism over shared memory is
cheaper in memory, in speed and in code; the price is an embedding page that serves the isolation
headers (`credentialless` lets other origins' resources load). The engine's modules still load
where there is no `SharedArrayBuffer`, so the refusal can be said. *2026-11-25.*

**A291. Cellar is a dependency from npm, not a release fetched into the tree.** `@bottlify/core` and
`@bottlify/cork` depend on `@bottlify/cellar` (`~1.4.0`) and import it by its name; the script that
fetched a GitHub release into `vendor/cellar/` as a lock file pinned it, and the install hook that
ran it, are gone. Cellar is the project's own, published from its repository's CI only once its
checks pass there, arm64 among them, with provenance: npm and the lock file give the same pin and
the same checked bytes the fetch did, without a mechanism of our own to keep. Core's dependencies
are two packages of this project, `@bottlify/cork` (loaded by URL, never imported) and Cellar (a
library, bundled into core's build); `check:boundaries` lets a file import a package only by the
name of a library among them. *2026-11-26.*

**A292. ReadFile and WriteFile do not probe the program's buffer page by page (temporary).** Windows'
kernel probes a buffer before a transfer and fails the call where a page of it is not accessible
(Wine's file.c `test_read_write` 3515-3580). Here a transfer into or out of guest memory is
answered without that probe: probing every page of the count by its page state (`accessibleSpan`,
which ReadProcessMemory and WriteProcessMemory use, `kernel32/process-memory.js`) doubled the call
(20000 ReadFile calls of 4 KiB into the program's own data, node 22.23.4, 4 vCPU, median of 5
after 2 warm-up, 3 invocations: 7.0-7.5 us a call before, 13.9-14.3 after; `regionAnswer` a call
is the cost). A bridge until the generic work: the memory layer saying in O(1) that a span is
plain committed read-write memory, so only a span holding a page of its own protection takes the
slow answer. That work lands the probe for both calls and removes this entry. *2026-11-19,
recorded here 2026-11-26.*

**A243 revisited: the executors' shared arena is no longer one of the engine's own costs.** The
translator's emitted functions, which a process of several executors kept in a 48 MiB arena
charged to the machine's memory as the engine's, are bodies of the run's cache (`cork/`), counted
under its budget beside the rest of it, and shared by every process of the run rather than one
process's executors. The run cache's budget is not yet inside the machine's (board U6); until it is,
the machine's memory no longer counts those functions. *2026-11-26.*

**A293. A 64-bit call's arguments are decoded, and its answer placed, by their kind (A278, and
A63's answer into RAX, revisited).** One parse of the signature comments
(`system/signature.js`) gives every type a kind - `u8`..`i64`, `f32`, `f64`, `ptr`, `size`,
`iptr`, `handle`, `struct` - and the bridge reads each x64 slot as its declared kind
(`bridge/internal/arguments.js`), where three helpers each patched the dwords a slot list had
read. The answer follows the same table: RAX takes a dword answer zero-extended for `ptr`
(`'pointer'` in the specs), `u8`, `u16` and `u32`, and by its sign for no `returns`, `i8`..`i32`,
`handle`, `iptr` (LRESULT, A63's case), `size` (A278's: `(size_t)-1` must be -1 whole) and `void`;
a kind no dword answer places (a float, a quadword, a misspelling) is refused when the function is
registered, where a misspelt `'ptr'` used to be sign-extended. What did not change: every value
is the one it was (the gate, `arguments.test.js`, holds the new decode to the old on seeded
registers and stacks), the size's cost of A278 stands, and A63's queue still carries a message's
parameters as dwords. A handler still takes dwords; handing it one value per parameter is the
next step of the same card, and changes every handler that reads a wide argument.
*2026-11-30.* *Revisited 2026-12-23:* the
kinds are read at 32 bits too, and say all there is: an address, a DWORD and a handle reach a
handler unsigned, a WORD as its sixteen bits, where each handler made them so at every use. A
function with no public prototype keeps a count of bytes, and a 64-bit program's call to it is a
divergence. No signature is guessed: a prototype is the documented one or the decorated name's.

**A294. Withdrawn: the translator's modules held half the machine's memory at most.** A ceiling on
the account's `translation` kind (`translationShare`, half of `machineMemory`) kept Doom 3's
demo from starving its guest under a 2 GiB machine (no refused `HeapAlloc`), but its hot code did
not fit: modules were let go and translated again (about 10 a second in the launcher, translation
at its 1 GB ceiling) and the game ran at 0-1 fps in its level. Withdrawn by the owner,
2026-12-03, until the page file (`roadmap/mmu.md`, step 8) and the shell's heaps moved into the one
memory make a share unnecessary. *2026-12-03.*

**A243 revisited: three memories, the machine's budget the guest's alone (the owner's ruling).**
There are three memories, each with its own control, none taking room from another: the guest's
memory (the bottle's RAM, the page file to come, the commit limit, and what the shell keeps inside
the guest's memory, the run's cache among it), the translation (the translator's compiled
modules, outside it), and WebGPU's objects. The machine's budget (`machineMemory`) is the first
alone: its account (`createRunAccount`'s `machine`) counts the guests' memories, the run's
cache's segments and its keeper's records. The engine's own parts (A245) and the translator's
modules are charged to the tab's account (`tabMemory`, no limit unless named), on the same holder
number of each process, and a translation take there lets cork's coldest modules go as before;
the modules kept for the run no longer give up room to the guest (`yieldsRoom` went), since they
hold none of it. Why: Doom 3's demo under a 2 GiB machine had 0.48 GB of engine and 1.3 GB of
translation in the one account, and its heap, its file reads and its `LoadLibrary` were refused;
a ceiling on translation inside it (A294) starved its hot code. Whether the tab's account should
have a default limit (a phone's tab is ended near 1.7 GB) is open. *2026-12-03.*

**A243 clarification, 2026-12-16. Saved thread state belongs to the process.**
Since `a12a5d683`, `contextStore` places saved registers directly in the Cellar run and returns
them after the last remote slice retires. They no longer require a `cpu/contexts` cache hold.
A run that only exits can therefore have zero cache segments. Keeper control bytes remain
accounted separately. Measure a positive segment peak with a real cache client such as a file
page. Reserving an idle segment would charge the guest for unused storage.

**A295. The disk is full when the run's memory has no room to hold what a program writes.** A
piece of a file being written is memory the run's cache holds (`page-file.js`); where the cache
has none left, even once the pieces being written are put as bodies it can take to its disk, the
write is refused whole as a full disk is on Windows (ERROR_DISK_FULL, STATUS_DISK_FULL) and said
once as a loss. Windows would have written it to a disk with room left; here every byte the program
wrote is inside the machine's one budget, and none is kept outside it. A piece the cache sent to a
disk that is full too, and cannot bring back for its memory being all held, is a read refused, said
once as a loss. *2026-12-04.*

**Writable file views.** Windows can defer writing dirty pages after unmapping a file. Here the
last writable view may hold the only copy of the changes, so unmapping flushes it synchronously.
On a refused write the view and its file remain held for retry. The call reports ERROR_DISK_FULL
(or STATUS_DISK_FULL to NtUnmapViewOfSection) and records a loss because the mapping remains
live. A retry writes the entire view, including any pieces that landed before the refusal.
FlushViewOfFile already leaves a view mapped on either outcome. *2026-12-16.*

**Patch output.** A named PA19 output that aliases either input fails with a sharing violation.
The implementation keeps an existing destination until decoding, callbacks and verification
succeed. A refusal before the first byte leaves it intact. This deliberately differs from
truncating it on open. A failed operation removes a newly created name or one that received a
partial replacement, so a new prefix cannot survive with an old tail. For caller-owned handles
the caller retains the file even on a short write and its position reflects the bytes accepted.
The input may be the output handle because verification finishes before writing. *2026-12-16.*

**A296. Every executor of a process of several translates for its shared layout, its own too.**
The process's own executor kept a layout of its own (the state and the tables at constant
addresses), which made its code a sixth smaller and the benchmark 7 % faster, and translated what
it ran on another executor a second time: in Doom 3's demo 78 % of one layout's blocks (81 282 of
104 698) were translated under the other as well, guest code 3.48 times over against 2.0 inside a
layout. The owner's ruling (2026-12-04): the translations' weight decides, not their speed. A
process of one executor keeps its own layout as before. *2026-12-04.*
A region another of its batch has whole is not emitted, so not stored by its own start: an executor
that comes to that start first forms it once more, within a run (the store's map of blocks finds it
in the next). Two threads of one SQLite, two executors, 3 runs an arm: regions formed 982 -> 899,
wasm held 3,640 -> 3,367 KB. *2026-12-26.*

**A297. Temporary: on the bundle's own thread an image's blocks are fetched before its frames
are mapped.** An image mapped from a bundle file is backed by the file where its blocks lie in the
run's cache, each frame filled as it is first touched, on whichever executor touches it
(`system/laid-image.js`, `mapFile`). A fill whose block is not there answers `later`, and the
thread waits for the block by name where it comes (Cellar 1.5's `reader.waitFor`,
`waitForAsync`): another executor asks the process to fetch it and waits there (`waitForBodies`);
the program's access on the process's own executor ends its slice and its thread parks in the
scheduler until the block commits (`frameComing`, `framesComing`). A host call cannot end its
slice: in a process on a thread of its own (`concurrency` 2 or 4) the run's thread fetches the
bundle, so the call waits for the block where it stands, answering its link meanwhile
(`bringNow`, `fetchNow` across the link, `bringBody`), and nothing is fetched ahead. What stays
temporary is a process on the bundle's own thread (`concurrency` 1) with a bundle that has to be
waited for (one on this device is read before `bringNow` returns): its fetch runs on the event
loop a host call holds, so every block the image needs is fetched before its frames are mapped
(`imageLies`), and they stay while it is mapped: on the run's disk, or in memory where there is
none or it takes no more (Cellar's `need`), so memory that is not there is refused to the program
as it asks for it. A view of a data file holds none of its blocks: one let go of that a host call
meets is a loss and the access's fault. A file whose blocks do not all stay, or one the program wrote, is written where it is
mapped. It goes once the bundle's fetch runs on a thread of its own in that configuration too.
*2026-12-10, narrowed 2026-12-12 twice, 2026-12-21 and 2026-12-24.*

**A298. A thread resumed in two turns and suspended again before each ended takes the processor at
its next resume.** A turn is counted in retired instructions (`threads.js`), so a thread that
suspends and resumes another in a loop meets the turn's end at the same place of its loop every
time; where that place falls between its SuspendThread and its ResumeThread, the other thread is
suspended at every choice and never runs, though it is ready most of the time. Windows' clock ends a
quantum anywhere, and the thread runs. Here the thread so passed over twice (`PASSED_SUSPENDED`)
ends the resumer's turn at its resume, ranked as one starved; an equal or higher priority only.
Found by `executors-parked-calls.itest.js`: on one executor, three workers sleeping and taking one
critical section while the main thread suspends and resumes each, half the runs never ended.
*2026-12-11.*

**A299. WebGPU uploads use fixed memory directly, and nothing the engine makes can grow in place.**
In headless Chrome 159 on Apple GPU with cross-origin isolation, both
`GPUQueue.writeBuffer` and `GPUQueue.writeTexture` accepted a four-byte view at offset four
of a fixed SharedArrayBuffer and of shared WebAssembly.Memory. Both rejected the same view
over a growable SharedArrayBuffer or resizable ArrayBuffer, even with an explicit length.
The queue requires fixed capacity. A staging buffer served those two cases until no part of
the engine made such a buffer: the run's memory is a WebAssembly.Memory, whose buffer is of a
fixed length however it grows. `check-machine-buffer` fails on a new one, and the queue itself
throws on a view of one.
The test wrote RGBA bytes 42, 43, 44, 45 to a buffer and a one-pixel rgba8unorm texture.
Readback through a mapped GPU buffer matched all eight bytes for all four inputs with
the adapter.
Firefox and Safari are not measured: whether their queues take a view of shared WebAssembly
memory is not known here.
*2026-12-14; the staging buffer went 2026-12-23.*

**A300. The translation store requires Cellar's countNames.**
Opening the store and reporting statistics count committed records in the shared
index with `reader.countNames(prefix, RECORD_END)`. Listing names would allocate
a string per entry and a collection just to count them. Only seed export needs
the names. Cellar 2.0.0 provides this contract (1.4.3 did not); core and cork
take it by their `~2.0.0` range.
*2026-12-15, supersedes the fallback in `e8cf063e0`.*

**A301. A heap keeps the frames its freed blocks leave whole backed, up to a bound.**
A block a heap frees (`HeapFree`, the guest heap's slabs) leaves its whole free frames backed
for the heap's next blocks, up to 256 frames (16 MiB) or a 64th of what the arena has handed out;
past that the oldest are given back, neighbours in one call, and all on `HeapCompact`,
`HeapDestroy`, or a backing the memory has no room for. A program that frees and allocates the
same sizes had each frame unmapped and mapped again, the space's layout moved each time (Doom 3:
37360 maps by the heap in 330 s; a mixed-size node scenario maps 81559 frames with no keeping,
42038 keeping 4 MiB and 2879 keeping 16 MiB). The kept frames lie in the bottle's RAM, not
past it. Every kept frame a heap's block takes is zeroed first, as the frame committed again
read: NT's heap decommits a freed block's whole pages once more than 64 KiB is free, so a
block on them reads zero, and Doom 3 read a pointer from such a block and faulted when it read
the old bytes instead. A frame that cannot be zeroed is mapped again; a reservation or a view
takes none. `HEAP_ZERO_MEMORY` zeroes as before. Commit, `GetProcessMemoryInfo` and
`VirtualQuery` answer by blocks and do not change. One that no block has wanted for 10 s
is given back where the run loop hands its thread over, four at a time, so that a program between its
scenes keeps none:
a longer wait is where a frame is seldom used again (Doom 3's demo, five runs of 60 s: none to 96 of
some 11 100 used again had lain longer). In Safari a page once touched stays the tab's, so the tab is
no smaller: what is given back serves another in place of a page not touched yet. *2026-12-18, the
10 s 2026-12-31.*

**A302. A Direct3D 8 or 9 buffer's bytes are guest memory's alone unless it is dynamic, and a lock
waits where a draw not played yet has still to read them.** Direct3D keeps a managed resource's
system copy and one on the GPU, and a default one's on the GPU, whose memory a lock lends out.
Here the lock hands out the system copy, guest memory, and the renderer kept a third in the run's
cache to upload from; now it sends the unlock's bytes straight from guest memory. Reading them back
from the GPU instead would make a lock wait for a frame. What the processor reads of such a buffer to
make a draw - the indices of a fan, a flat-shaded strip, a wireframe or points, and the vertices of
points - goes to the graphics worker with the draw. An indexed strip with 0xFFFF (0xFFFFFFFF in 32
bits) among its indices is rewritten too, and looking for one at every strip would cost each draw its
indices: what the strips drawn span is looked through once, at the first draw after a lock that lets
the program write there, and where one is found every strip's indices go with its draw until the next
such lock. They were looked for at that lock, and by then a frame of a buffer nobody locked could be
out on the disk with the worker still to read it. A look that finds none costs 5 us at 3000 indices
drawn, 39 at 30000 and 140 to 280 at 100000 (16-bit, median of 200 looks made at a lock, node 24 over
a test's shared memory; at a draw and in a browser not measured). A dynamic buffer keeps the third copy: its many
small writes gather there for one upload a frame. *2026-12-21, indices 2026-12-22 and 2026-12-26, the
default and system pools 2026-12-24.*

**A303. Views of one file agree at the edges of a turn, through the file.**
Windows keeps one copy of a file's pages, which every view and handle reads and writes. Here the
volume's file is that copy, and a view's frames are filled from it (`kernel32/file-views.js`): a
handle's write is put in every view at once, a view's written pages are found by the engine's
write watch and go to the file when they are flushed, unmapped or read by a handle, and at the
edges of a turn where another view of the file stands. So a store through one view is in another
from the next turn on, not within one, and a process in a worker of its own is not told of
another's. One frame under several views would end both limits: Cellar's `share` takes only a frame
with no source, and a view read only cannot lie on a cached block while the engine has no page that
faults on a write alone. *2026-12-21.*

**A304. A lock let go of is handed to nobody, on every Windows this machine can be.**
Windows XP handed a critical section left to its first waiter; since Server 2003 SP1 the leave frees
it and wakes one waiter, which has it only if nobody took it by the time it runs. LockCount is kept as
it has been since (a free bit, a bit for no waiter on its way, the waiters counted down; -1 free, -2
held), also for an XP program, which finds -2 where it had 0. Handed over, a thread that lets go and
takes again at once lost its lock in between: a seek and a read of one file, each under the file's
section, read another's record in 4 200 of 6 000 on one processor and in 16 on three (`archive.c`,
`stream`); now in 0 to 2, and in 7, where a native program with an unfair mutex loses some too. SRW locks are
the same, woken as a writer or as the readers before the next. A waiter passed over for 100 ms of the
guest's clock is handed the lock (the bound is chosen, not Windows'). *2026-12-22.*

**A312. The millisecond clocks step by one millisecond, whatever timer period a program asks for.**
On Windows GetTickCount goes by the system's tick, "typically" 10 to 16 ms, and timeBeginPeriod
does not make it finer; timeGetTime's precision is "five milliseconds or more" until a program asks
for a period ([the page](https://learn.microsoft.com/en-us/windows/win32/api/timeapi/nf-timeapi-timegettime),
[both measured](https://randomascii.wordpress.com/2013/05/09/timegettime-versus-gettickcount/)).
Here both, GetTickCount64 and the shared page's count are whole milliseconds of the clock
QueryPerformanceCounter reads: no program can count on a coarse one, and a game that times its
frames by either runs smoother. Look again at a program that breaks on it, one that waits for equal
answers in a row. *2026-12-22.* A wait or a timer of n milliseconds is over n after the last whole one of
the same clock (`dueAfter`): Windows adds a relative time to the system clock's, which moves in
ticks, and looks for what is over [at a tick](https://learn.microsoft.com/en-us/windows-hardware/drivers/kernel/timer-accuracy).
The system time moves at the same ticks. By timeGetTime and GetSystemTimeAsFileTime a wait is
never short; by QueryPerformanceCounter it may be, by less than a
millisecond, as [Sleep's page](https://learn.microsoft.com/en-us/windows/win32/api/synchapi/nf-synchapi-sleep)
allows. Rounded up instead, each was n + 1: a limiter on Sleep(16) drew 59 frames a second, not 62.
Where the clock is behind the
host's after a stall it catches up in the program's waits, but by more than a millisecond only
once the event loop has had a turn since the program ran: an answer already on its way ends a wait
before its time-out does. One that takes the host longer than that turn may still come after it.
*2026-12-26.*

**A314. Sleep(0) gives its turn to any thread ready, one of lower priority too, on every Windows.**
[Its page](https://learn.microsoft.com/en-us/windows/win32/api/synchapi/nf-synchapi-sleep) says so
of every Windows but XP, where the turn goes to a thread of equal priority alone. Kept to XP's rule
on one executor, a program that spins on Sleep(0) for a worker below it ran its whole turns out
while the worker stood ready: Call of Duty 4's main thread 5.8 million times in 170 s. Which thread
runs next is nothing a program can count on, so the later rule breaks none of XP's. *2026-12-22.*

**A315. A `rep` counts as one instruction, at both widths and on every tier, and is charged to the
turn by what it moves; a known routine counts as one where it runs as one.** A processor's counter
of retired instructions says the same of a `rep`; long mode and both interpreters did it already,
and 32-bit translated code counted N + 1. The virtual clock follows the count, and a figure of
instructions a second taken before is not comparable where a program copies much. The turn's
budget does not (*2026-12-25*): a `rep` that goes on past a page takes a unit off it for every 16
bytes copied or filled, or for each element compared, and ends the turn inside itself once it is
spent, as a processor's interrupt does. Charged 1 whatever its size, a loop of 16 MB copies held
its thread for one turn of 206 s and a loop of 64 KB ones for 0.4 s, a thread of priority 15 ready
beside (node 24.24, x64, one run each); no turn is over 40 ms now. A fault or a turn's end in the
middle leaves ecx, esi and edi as far as the elements went, the instruction uncounted; every entry
moves a page or an element at least, so one begun again always ends. Before that, one of 64 MB holds its thread 9 to 17 ms as a fill or a copy, 23 as a
`scasb`, 58 as a `lodsb` and 340 as a `movsb` onto its own next byte, which goes by the element
(node 24.24, x64, the worst of three runs). A routine told by its code is one instruction
translated (`helpers.js`), or a unit for every 16 bytes where it copies, fills or reads
(`crt.js`), about what its own loop takes; interpreted it is its own. With TF set a `rep` stops
after each round instead (A324). *2026-12-23.*

**A305. A starved thread is raised for 62.5 ms of the processor, not for one turn.** A thread ready
for four seconds of guest time and passed over outranks everything for its next turn, then stays
level with time-critical threads until it waits or the 62.5 ms are used; one thread at a time. A
call its host answers later is no wait: the rest is its own once it answers. One
turn is a quarter of a millisecond, so a thread that held a lock the main thread polled with
`Sleep(0)`, a priority above it, did not finish 16 million instructions in 50 s; now it does in
4.1 s, 147 million in 8.1 s. Microsoft's
[Priority Boosts](https://learn.microsoft.com/en-us/windows/win32/procthread/priority-boosts) says
only that priorities are raised so that no thread is starved. The rest is from course slides on
Windows 2000 to Server 2003
([HPI](https://osm.hpi.de/bs/2007/Slides/Unit04/4.5_AdvancedScheduling.pdf)): four seconds, a
quantum doubled, and a client's quantum of two clock ticks, here of 15.625 ms. A present Windows
may differ. The price: a thread that never waits, beside a lower one that computes, stops for 65 to
70 ms every four seconds (6 stops in 26 s, one executor, two runs; none before), as it would on one
processor there. A renderer waits in Present, and its lower thread does not starve. Among equals a
turn is a quarter of a millisecond of time, whatever it calls: on one executor a renderer beside a
computing thread of its priority gets half the processor, as on one processor of Windows, where
turns counted in instructions left that thread some 4 % (a frame of 8000 host calls 8.4 -> 17.4 ms,
the thread done in 8.0 s and not in 14; medians of five runs). On two executors or three neither
changes: 11.3 and 11.4 ms. *2026-12-22.*

**A311. A thread keeps its place among its equals for 3 ms of the processor, however many turns
that is.** The host looks every quarter of a millisecond, and that is its own business: on Windows a
thread runs until its quantum is used, it waits or it gives its turn away. Losing its place at each
look, a thread was cut in half between two calls that belong together, a file's seek and its read.
A thread whose wait ends goes before its equals, behind those woken earlier, unless it has had 5 ms
of the processors more than the ready thread, of its priority or above, that has had the least;
`Sleep(0)` and `SwitchToThread` put it behind them. Time slept, suspended or spent waiting for the
host is not saved up: a thread back from it has had as much as the least of those of its priority or
above. One above them all, a sound's at time-critical priority, never stood longer than the 0.25 ms
turn it woke in, before or now. A305's raise is above all this. The 3 ms are chosen, not Windows' (some 30 ms
there): at 20 ms a renderer beside a computing thread had 72 to 84 frames of 600 over 25 ms. Medians
of five runs, the lookups of three, Node 24.24.0, 4 cores:

| | instruction turns | 0.25 ms turns | with the 5 ms |
| --- | --- | --- | --- |
| lookups cut in half, worst of four programs, of 3000 (3 executors) | 21 | 427 | 23 |
| frame beside a computing thread, 1 executor | 7.7 ms | 13.4 ms | 11.9 ms |
| that thread, 1 executor | not done in 14 s, 0.7 s of it had | done in 7.8 s | done in 7.2 s |
| the frame on 2 and on 3 executors | 9.9, 9.8 ms | 9.0, 10.1 ms | 9.1, 9.3 ms |
| calls of a `Sleep(0)` loop beside an equal, a run (3 runs) | 2172 | 2150 | 330 |

The first column never lets the computing thread finish: that is why the short turn exists. The
price: on one executor one run of five had 42 frames of 450 over 25 ms, the others 2 to 6. The
table is from before 2026-12-24, when what a thread had was counted from its last turn at the back,
however long it slept in between, and a used 5 ms sent it behind its equals at a wait's end: 1 ms of
work and 10 of wait by turns was late in 333 waits of 1666 beside one computing thread, by 5 ms, by
35 beside seven. Now none that asks for no more than its part is (virtual clock,
`kernel/internal/turns.itest.js`).

Of several threads whose slices ended on a call of the host, each to go on once it is answered, the
one answered first goes on first; the place each had is from before it asked. *2026-12-31.*

Windows raises a thread's priority when its wait ends and lowers it a level at each time slice it
completes ([Priority Boosts](https://learn.microsoft.com/en-us/windows/win32/procthread/priority-boosts)).
That was tried and starves: one that waits before each slice ends never completes it, and its equals
had nothing until A305's raise. A wait that pays for the quantum by its length was tried in four
forms: two threads that wait by turns pay for one another, and on several executors a wait was paid
for by what ran elsewhere while a thread stood here for 1.75 s, in 2 mixes of 1600. Comparing what
threads had needs neither. The quantum was 5 ms; what it and the lead allowed at a wait's end buy,
over 2400 mixes, 800 on each of one, two and three executors, 2 s of a virtual clock each:

| quantum, lead | longest stand of a ready thread, ms | waits ended late, % |
| --- | --- | --- |
| 5, the rule before | 40, 20, 10 | 12.5, 9.9, 5.7 |
| 5, 5 | 55, 26, 17 | 8.4, 6.4, 2.7 |
| 5, 3 | 55, 28, 14 | 14.2, 10.2, 5.3 |
| 3, 3 | 33, 15, 45 | 10.7, 8.7, 3.6 |
| 3, 5: taken | 33, 15, 9 | 2.8, 3.6, 1.5 |
| 2, 5 | 25, 12, 7 | 3.7, 3.6, 1.6 |

The lookups cut in half, the reason for a quantum, are as they were: 16 of 3000 at 3 ms, 17 at 2, 29
at 5, 25 with the rule before, medians of five runs that spread from 12 to 66. The price: a thread
of 1 ms of work and 1 of wait has half the processor beside one that computes, its part, where it
had a third. *2026-12-22, revised 2026-12-24.*

**A309. An object's value in a D3DX effect is a pointer of the process, a structure's members follow
one another unpadded (`d3dx9/effect-model.js`).** A texture, a string or a shader takes four bytes of a
parameter's data at 32 bits and eight at 64, which `D3DXPARAMETER_DESC.Bytes`, GetValue and SetValue
count, and a structure of a FLOAT and a texture holds the pointer at its fourth byte. That is how
Wine's d3dx9 lays them out (`sizeof(void *)`, each member after the last); it was not measured on
Windows, whose documentation gives no 64-bit layout. A 64-bit program that reads or sets such a
structure whole and finds the pointer elsewhere, or a call refused for its Bytes, would show it
wrong. *2026-12-22.*

**A310. Eight checks of Wine's ddraw tests are left failing.**
Of 116000 (winetest 8233e7e4b in Chromium, SwiftShader; 199 failed before), these say something of
Windows that is not a rule we could follow:
- ddraw1.c:5771, 5778, 6478, 6505: DeleteAttachedSurface leaves a reference too many on the next
  surface of the chain, in one case on the front buffer and in the other not. Wine marks them to do.
  Copied, a program that lets go of all it took would keep the surface and its memory. Another look
  if a program is found that counts on it, or a rule that gives both cases.
- ddraw4.c:16287, twice: ComputeSphereVisibility answers that a small sphere well within a volume
  scaled by ten crosses every plane. Wine marks it to do. The planes' distances do not say so in
  any scaling tried. Another look with the formula.
- ddraw7.c:14618: DrawIndexedPrimitiveVB of nothing from a buffer never locked fails, once. Wine
  marks it to do. Another look if a program stops at it.
- dsurface.c:1950: a depth buffer asked for by 24 bits is described as 24 bits a pixel. Wine's test
  says it is the hardware's to choose; ours is 32 with the top byte unused, which Wine's
  test_depth_readback reads. Another look with a card of the time that has packed 24-bit depth.
*2026-12-22.*

**A307. A Direct3D 7 Execute refused memory half way leaves the instructions before it done.**
Elsewhere a call takes its memory before it changes anything, so that a refusal leaves things as they
were. An execute buffer is played as it is read, and what its next instruction needs is not known
before: the program is answered E_OUTOFMEMORY with the draws before it on the target, as after any
instruction that fails. *2026-12-22.*

## Graphics replies under pressure (2026-12-15)

The graphics worker serves several roots. A full reply ring must leave it
free to play the others. Write directly in the ring as long as it has room.
On congestion, keep only the unfinished suffix and following replies in the
run and finish that same record asynchronously. Closing a root waits for
the outstanding write before releasing the ring. A failed startup has no
queue and never waits to report its failure.

The engine can wait for room in its own call ring. It must not dispatch
guest callbacks inside the encoder. Give each wait ten seconds, in line
with the graphics attachment timeout. If the reader makes no room, close
the ring and fail the write. A very slow device may therefore lose its root.
One deadline per wait keeps the thread asleep until a notification or expiry.

**A306. A window made without a menu has its class's, and its client area is lower by the bar.**
As on Windows: `lpszMenuName` is read when the class is registered, by the encoding of the call,
and each window gets a menu of its own, destroyed with it. The menu is looked for in the module
that makes the window, then in the one that registered the class; one that neither has leaves the
window without. The bar takes its room, so a program sized to a taller client area can look
different: the journal says once a class that its menu was loaded. A
dialog has the menu its template names, else its class's, and is made taller by the bar, since a
template gives the size of the client area. *2026-12-22.*

**A308. A file dialog waits for a person, and in an unattended run it is cancelled aloud.**
`GetOpenFileName` and `GetSaveFileName` show one dialog of ours over the bottle's volume; before,
each was cancelled at once. So a program that opens one by itself, as an installer asking for a
disc, now stops for an answer. With `unattended` there is nobody to give one: FALSE with an
extended error of zero, and a divergence for each call. The dialog opens in the folder of the name
it is given, else `lpstrInitialDir`, else where a file was last chosen, else the current directory;
Windows 7 and later look at the program's history first, which is not kept from run to run. A
hook, a template and the Help button are left out until their step in `roadmap/file-dialogs.md`,
and each call that asks for them says so. *2026-12-22.*

**A316. Guest code of ours has no unwind data at 64 bits; its frame is read off its bytes.** A
fault inside a routine of ours, or in what it calls back (`qsort`'s comparator), reaches the
program's `__except` as on Windows: our unwinder follows the routine's instructions from its entry
to where it stopped (`kernel32/routine-frames.js`), and ends the walk where it cannot, rather than
enter a handler with wrong registers. No `RUNTIME_FUNCTION` describes the code, so a program that
walks its own stack with `RtlLookupFunctionEntry` gets none for it and takes the routine for a
leaf, which most are not; revisit when a program is found that does. *2026-12-24.*

**A317. What GDI draws that no picture of Windows' shows is drawn like its nearest neighbour.**
Lines, hatches, gradients and mirrored rectangles are drawn to the hash of Windows' own pictures
(Wine's `dib.c`). Those pictures leave cases out, and these were chosen, not measured. The dashes of
`PS_DOT`, `PS_DASHDOT` and `PS_DASHDOTDOT` are runs of 3 / 3, 9 / 6 / 3 / 6 and 9 / 3 / 3 / 3 / 3 / 3.
A dash runs on round the corners of a polyline, an arc and a stroked path, as it does round a
rectangle's. A gradient on a 5-6-5 surface is dithered in five bits of each channel, green
included, as 5-5-5 and 4-4-4 are. Under `LAYOUT_RTL`, `FillRect`, `FrameRect`, `InvertRect`,
`Ellipse` and an opaque text rectangle cover their mirrored pixels as `PatBlt` and `Rectangle` do,
where a region is one column before them. A picture from Windows of any of these settles it.
*2026-12-24.*

**A318. A sound no device has taken for half a second is played by the clock, one that never
started as one that stopped.** PlaySound without `SND_ASYNC`, MCI's `play ... wait` and MCI's
notice end with the sound, and before the person's first click a page's sound context takes
nothing: a program held until then would stand at its first beep. So the sound ends at its own
length by the clock, and is dropped, not kept for the click: heard then it would come late, over
whatever plays by then. A sound still going when the context starts is heard from its beginning,
and those who wait for it wait to its end. The half second is chosen, not measured; a sound
shorter than that lasts it (`createCursor`, `winmm/player.js`). *2026-12-24.*

**A319. The firewall's manager keeps what it is told and keeps nothing out, and the Games Explorer
lists games nobody sees.** A bottle has no firewall, no Games folder and no parental controls.
`HNetCfg.FwMgr` (from XP on) reads as off, answers that every port is allowed, and keeps the
programs and ports a setup lets through in the registry, where XP's own firewall keeps them, for
every Windows; a program added again takes the place of its entry, where the page has E_UNEXPECTED
for an object already in the collection. `IGameExplorer` (from Windows Vista) lists a game under
`GameUX\Games` without reading its definition file and lets everybody play. Each says once that
nothing acts on what was kept. Not there: `HNetCfg.FwPolicy2` and its rules, `gameux`'s
statistics, and a profile's services, ICMP and remote administration settings. *2026-12-24.*

**A320. A fault that a routine of ours answers itself is heard when Windows' own would be.**
`lstrlen` and `lstrcpy` answer 0 for memory that cannot be read or written, as under the exception
handler Windows runs them in: a vectored handler hears of the access violation first, the program's
frames do not. A pop from an interlocked list whose entry went from memory starts again unheard, as
the kernel has it, at most 1024 times in a row with the list as it was, its head and sequence
unchanged, a bound chosen here; then it is the program's access violation
(`kernel32/routine-faults.js`). A `PAGE_GUARD` page inside the string is the program's exception,
not a 0: the handler in Wine's kernel32 takes access violations alone, and Microsoft's documentation
does not say. A page made read-only refuses the host's `lstrcat` and `lstrcpyn`, as on Windows,
where `lstrcpy`'s guest code writes it (A248). A program found to rely on the other answer reopens
it.
*2026-12-24.*

**A321. A Reset makes its surfaces beside the ones it replaces, so it needs room for both.**
Windows lets the old ones go first. Here a Reset the heap has no room for answers E_OUTOFMEMORY,
keeps the surfaces there are and leaves the device to be reset again, said once as a loss. Given
back first, they could not always be had again when the second try is refused too: storage a read
back is still coming to is held until it has come, and another thread may take what is free. A
device without surfaces, or with addresses no longer its own, would be written through by the
program all the same. It takes a moment's 6 to 25 MB; a program in a bottle with less left than
that is refused a mode Windows would have set. *2026-12-24.*

**A322. A Direct3D 10 or 11 call past the pipeline's slots is ignored whole where it sets, and
answered for the slots there are where it gets.** The documentation gives each count its range
(from 0 to the kind's slots less the first) and does not say what a call outside it does; none of
Wine's tests makes one, and no real Windows was asked. A setter does nothing at all, as the runtime
does with too many viewports; a getter writes as many places as there are slots at the most, null
for a slot that is not there, so that a program releasing what it was handed finds nothing of its
own memory. Each is said once (`d3d10/slot-calls.js`). Direct3D 10.0's sixteen vertex buffers are
held to 10.1's thirty-two. *2026-12-24.*

**A323. The DNS client answers IPv4 addresses, and keeps an answer a minute.** The network's
resolver is handed a name and hands back addresses: no other record, no time to live, no reason.
`DnsQuery` for any other type is DNS_ERROR_RCODE_NOT_IMPLEMENTED and is said once, never "no such
name", which would be a claim about a name nobody asked; without a network it is
DNS_ERROR_NO_DNS_SERVERS. An answer's time to live is 60 seconds, for which it is kept and
listed: Windows keeps what the server says. The cache is a process's own, where Windows' is the
machine's. *2026-12-24.*

**A324. A thread with TF set is interpreted an instruction at a time, and a call into the host is
no step.** The host looks at TF between runs of code and, while it is set, runs one instruction on
the JavaScript interpreter and raises vector 1 after it (`stepOnce`, `cork-host.js`): one a round
of a `rep`, none after a load of SS until the next instruction, none from an instruction that
faulted. Translated code is told nothing: its `popf` alone looks, and leaves before one that sets
TF, so a program that never sets it pays a load and a test a `popf`. A function of ours is one
port write, where Windows has a body a program could step through: the step comes after the
function's return, and a program that counts the instructions inside a system function counts
fewer. *2026-12-24.*

**A326. A run that names no cores has two at most, whatever the host has.** It had the host's
processors less two, up to eight. On eight processors (Xeon at 2.2 GHz, NVIDIA L4, Chrome 159, dev
3443f70e3), six against two: Call of Duty 4's demo in the player, two runs each, 17.0 and 17.0
frames a second against 20.8 and 21.3 over 10 to 85 s of the level, level after it, the tab in its
second minute 1937 and 1978 MB against 1553 and 1552; Crysis' CPU benchmark, 5.15 frames a second
against 5.73 and 5.82 in its first round, 8.64 against 8.22 and 8.39 in its second, the tab 4372 MB
against 3543 and 3396. The program is told of two processors. One with three threads at work and
more is not measured, and names its `cpu.cores`; a rule that opens a third as two are full and a
thread waits is the general answer. *2026-12-24.*

**A327. DXT textures stay compressed on the GPU unless the configuration says otherwise.** They were
decoded by default, on a note that on some hardware such uploads had jammed the GPU process; no
hardware, browser or case was ever recorded. On an NVIDIA L4 (driver 620.73.04, Chrome 159, dev
3dfca3975), decoded against compressed, the card's memory: Doom 3's demo 882 against 474 MB, Call of
Duty 4's 879 against 605 and 621, Crysis 665 against 505; frames level or better, the tab the same,
the picture the same by eye. Eleven minutes of Call of Duty 4, 23 908 frames, met no device error.
Other hardware is not tried: `graphics.compressedTextures: false` is the way back. *2026-12-24.*

**A348. Texels a program asks its driver to compress are compressed, and lose what blocks lose.**
`glTexImage2D` with an S3TC format and plain texels lay on the GPU as RGBA, four to eight times the
memory the program asked for. The GPU makes the blocks now, by the encoder D3DX uses here; another
driver's would be other blocks of the same picture. The generic formats are ours to choose: DXT1
for RGB, DXT5 for RGBA. A texture written in part or drawn into after that goes back to texels and
stays there: compressing it again at each write would lose more of the picture every time.
*2026-12-25.*

**A328. An executor is opened by need and let go by the lack of it, not by a thread's first wish.**
One was asked for as soon as two threads were ready at once, or as the last run had them, and went
only after ten seconds without one slice: a thread of a millisecond a second held a worker, its
translator and its code for good. Now one more is asked for when, in several windows running, a
thread stood ready while every open executor was busy for a good share of the window; one goes when
for a long time next to nothing ran on it, nor the threads that live there: a hundredth of each
second keeps it, a millisecond does not. It went at first when all were seldom busy at once, and a
game's main thread that filled one lost it every half minute, a second of slow frames each time,
while the process's own played the graphics between turns. A thread an affinity mask binds gets its
own at once, `cpu.eager` opens all as before, and the most stays A326's. A thread that spins without a call into the host cannot be told from one that computes: it
may have one opened for nothing, and the report names it. Since 2027-01-01
a thread that stood so for half of a quarter of a second has one asked for at once: with two
executors from the start Call of Duty 4's load showed no stop of 4.5 s but two of 1.3 (three runs),
and several seconds of need were nearly all of it. Nine tenths were asked for at first, which no
load comes to: of two threads that only compute, one stands for 0.77 to 0.82 of the time, the rest
being the turns' own; then six, which one load of that game in six stayed under for two seconds.
Warcraft 3, which one executor is enough for, comes to 0.35 at the most. One that opens as the program
runs takes the code it ran lately before a thread is put on it, 2 s at most (`cpu.takeCode`). Doom 3's
demo, its second opened at 52 s (by a need lowered for it), two runs each by turns, fake GPU, 4-core VM:
the longest frame in the 10 s after 739 and 684 ms without, 320 and 267 with; threads let on it 0.9 and
1.0 s later; the renderer 961 and 895 MB, and 950 and 920. *2026-12-24, 2027-01-02.*

**A329. User-mode scheduling is there in a 64-bit process and refuses.** Windows 7 to 10 on x64
have kernel32's thirteen UMS functions. The engine does not let a program switch its own threads,
so each answers zero with ERROR_NOT_SUPPORTED, the documented answer of a machine without it and
Windows 11's to every call, and says so. The names cannot be left out: Visual C++ 2013's
Concurrency Runtime looks one up on Windows 7 and later and throws when it is missing, though it
schedules on ordinary threads. A 32-bit kernel32 has none of them. *2026-12-24.*

**A330. A bottle's own Visual C++ runtime goes before the engine's, for the whole process.** On
Windows an installed runtime answers; ours is for a bottle that has none. It is one choice a
pair, made by the C runtime's file as the process starts and the same for a library loaded later:
a C++ library allocates and throws through the C runtime under it, and two of those are two heaps.
The exceptions, each with its reason. `MSVCR80.dll` stays ours, its calls being guest code.
`MSVCP120.dll` without `MSVCR120.dll` is passed over: it imports 63 names ours does not have,
where Microsoft's `msvcp80` and `msvcp90` miss 10 and 9 and stand over ours. `MSVCP140.dll` alone
decides for 2015 to 2022: it stands over the engine's universal runtime, which stays. D3DX stays as it is,
the engine's before a copy in `system32`: two of it in a process share no format. A file put in
place while a process runs counts from the next one. *2026-12-24.*

**A331. In Safari, draws by indices the GPU itself wrote earlier in the same frame may be missing.**
Safari 26.6.2 holds indices written between a draw's encoding and its submit to what an earlier
frame's draw of the same range was proven against, and drops the draws of that buffer without a word
(`tools/run/webkit-probe/index-order.html`). What a program writes goes to the GPU before a frame's
first draw is encoded; what a Direct3D 11 view writes into an index buffer keeps its place among the
frame's calls, and is not covered. No program that does so has been looked for. *2026-12-24.*

**A332. With a graphics worker an OpenGL buffer's store that finds no room is a loss in the report
and not `GL_OUT_OF_MEMORY`.** The worker alone keeps a buffer object's bytes and takes their room
when it plays `glBufferData`, after the program has gone on; `glGetError` would have to wait for
it at each call. The program is not told, the report is. Without a worker, and for a buffer the
program has asked the bytes of, the error is raised as the specification has it. *2026-12-24.*

**A333. A 64-bit process has Direct3D 1 to 7, which Windows' own 64-bit ddraw.dll has not.** There
IDirectDraw7 hands out no IDirect3D7 and refuses a texture with E_NOINTERFACE (Wine's ddraw7.c,
`is_ddraw64`). Here it hands out IDirect3D7, and the device works as at 32 bits; a texture it refuses
as Windows does, and one is made through IDirectDraw4 or an older one (`d3d7-64.itest.js`). A program that asks and is
answered draws, where on Windows it would have taken another way or stopped. Of Wine's checks at
64 bits these stay failed: ddraw7.c 6354, 7792, 8456, 9614, 10530, 11134 and 13424. *2026-12-24.*

**A340. In JavaScriptCore a bottle reads memory by the frame table.** One run, faster
in V8, is slower there where memory is short. Doom 3 in 512 MiB (Safari 26.6.2, M1, one executor,
two runs each by turns): 28.8 and 30.9 frames a second in one run, 50.4 and 40.6 by the table; the
tab 2,799 and 2,787 MB against 2,415 and 2,462, its peaks 3,248 and 3,954 against 2,939 and 2,762;
the level 14 to 23 s later. In 1 GiB one run gave 54 frames, so it is not the way of reading. Why
its malloc is 350 MB larger is not known: a memory in one run is longer (200 MiB with the same given
out), but that its length puts the engine's collections off is refuted (WebKitGTK 2.52.6, Doom 3 in
512 MiB, one run of 200 s: 60 collections on the program's thread, 52 MB alive at the last). The
frame rates are in doubt: the Mac has 8 GB, and that evening Safari's graphics process held 3,192 MB
with no program open, 12.3 of 13.3 GB of swap were in use and 1.5 to 2.0 GB of the tab were swapped
out. The 350 MB stand. To be measured again after a restart of Safari, before this is kept for
speed. *2026-12-24.* Of any size since 2026-12-25, not under 640 MiB alone: Call of Duty 4 in 1 GiB
(WebKitGTK 2.52.6, one run an arm, the tab in its seventh minute) held 3,796 MB in one run and near
1,950, at rest, by the table (both 898f24f18; 7.6 and 6.0 frames a second); on a later build 3,717
in one run grown as used, and 3,166 with the memory made whole at once. The three in one run grew by
some 300 MB a minute to the end, one heap not collected after the 150th second. With places the
cache's next range lies at the far end: the memory went from 536 to 997 MB in one step in the 20th
second, every page of it written.

**A341. In JavaScriptCore a bottle is 512 MiB unless the page asks for more; elsewhere 1 GiB.** Safari
pays for a memory's length and not for what of it is written: with 1 GiB Doom 3's tab held 2,791 MB in
the second minute and 3,019 at most, with 512 MiB 2,253 and 2,525, at 54 and 51 frames a second (Safari
26.6.2, M1, one run each); 410 MB of the larger were pages we never gave out. A program that commits
more than 512 MiB has the page file there, or a page that sets `memorySize`. *2026-12-24.*

**A342. An executor whose tables find no pages does not open, and nothing is moved for it.** Each past
the first needs 16 MiB in a row, and a bottle long in use rarely has them free. Making them - the
program's frames moved aside or put out - would be done on the process's thread in the middle of a
frame, which the program shows as a hitch; without that executor it only runs as it did. So the
pages are taken if they are free, else asked for again a second later, and the report counts the
refusals (`executorRoom`). Until 2026-12-24 every process took the tables of all it was allowed at
its birth: 49 MiB of a bottle at four, used or not. *2026-12-24.*

**A343. A thread that fills an executor lives beside the process's own.** On Windows any processor
does; here the process's own thread also plays the graphics' commands and answers every host call,
and a game's main thread stood behind both while the other executor idled. Found by its last seconds,
alone at it, it lives on another that is open, and the short threads live here. Its affinity mask
goes before, and so does a rate of calls that keeps it here (`HOST_BOUND`). Two that fill one each
stay as they are. On the owner's machine, two executors, one pair each, the first thread put there
from its start: Doom 3 34 to 36 frames a second for 25 to 27, System Shock 6.65 for 3.54. Whether
another program loses by it is not measured: `cpu.fillerBeside: false` puts it back. *2026-12-25.*

**A344. A handle is its low dword, whatever a 64-bit program put above it.** Windows takes a
handle's 32 bits but refuses a pseudo-handle whose upper half is not its sign: (HANDLE)0xffffffff,
or that with a bit above it, is ERROR_INVALID_HANDLE where -1 is the process (Wine's kernel32
process.c, test_Handles). Here all of them are the process. Refusing would be a test of every handle
of every 64-bit call, on the hottest road from the program into the engine, to turn down what does no
harm. To be taken again when a program is met that relies on the refusal. *2026-12-25.*

**A345. A call into a function the engine does not have returns zero where it can. TEMPORARY.** A
C runtime's caller takes its own arguments off the stack, so the stub of a missing one can return,
where an ordinary Windows library's stops the process with the function's name. It is a loss: an
error in the journal and the report, and a caller that wanted a double reads what its register held.
It stands in for the names those runtimes still lack (361 of ucrtbase's 2547 on 2026-12-25). To be
removed, and the process stopped as for the other libraries, once they are written and the reports
of the games on the stand show no such loss. *2026-12-25.*

**A360. Translated code of a page made not executable runs on, and code freed under another
executor runs to the end of its turn.** A page the program frees or closes to every access loses its
translation at once, and the call that did it goes on from the machine's state: a return into it
faults, as on a processor. Two departures are left on purpose. A page whose right to execute alone is
taken keeps its translation: just-in-time compilers take it and give it back around each write, and
translating their code anew each time would cost what no program that jumps into such a page by
mistake is owed. And an executor that is running the page as another frees or closes it drops the
code as a call of its own to the host comes back, or at its next slice, not at the next instruction. `freed-page.itest.js` holds the rest. *2026-12-25.*

**A346. A name is found from the Windows that brought it on, and an unsure one on all.** The
releases are learn.microsoft.com's, a function at a time (`common/exports-since.js`). That page
often names Vista for what XP had (GetScrollInfo), so a Vista date is taken only where nothing says
otherwise, and what is unsure or not looked up is given to every Windows and counted by
`check-export-releases.mjs`: a name found too early sends a program down a road we have, one
withheld wrongly stops it. The Wow64 calls stay on XP, whose 64-bit edition had them. No regression: run as XP, five of Wine's
tests end earlier than before, as they would there - advapi32:registry, iphlpapi:iphlpapi and
shlwapi:string import Vista's functions by name, kernel32:process and kernel32:locale call what
GetProcAddress did not find. The engine's own libraries reach such a function still
(`ownAddressOf`): Visual C++ 2013's threads run on XP, over locks XP has no name for. A program whose static imports name one is not started
(STATUS_ENTRYPOINT_NOT_FOUND), and a library that does is not loaded (ERROR_PROC_NOT_FOUND), so
that who asked goes on without it. *2026-12-25.*

**A347. A bottle's Windows is the bottle's, and a move to a later one leaves its files in place.** As a
machine has one Windows whatever runs on it, so a bottle: the one its first program was made for,
kept with its saved registry (`windows`; for one saved before that, the version the registry
names). A program that does not start on it - an import it has not, 64 bits before 7 - raises it,
and nothing lowers it; the header's version alone does not raise it. A run that names a Windows
gets that one. Vista moved the user's folders from `Documents and Settings` to `Users`; an upgrade
of Windows moves the files and leaves junctions under the old names. Here the files stay and the
new names are the junctions (`process/profile-links.js`): moving one from a bundle or a saved
session reads it whole, over the network it may be, and stopped half way parts a user's saves in
two; and a run on XP still finds them. A folder inside another linked one has no link of its own,
so a walk of either tree meets a file once; one of the whole disk that does not skip reparse
points meets it twice. `GetFinalPathNameByHandle` answers the old name. *2026-12-25.*

**A361. Temporary: a pass of more than 480 draws by index is ended and begun again where the browser
forgets its stencil reference.** Safari 26.6.2 (M1) begins such a pass anew by itself, near its 511th
draw by indices just written, and gives the reference to neither that draw nor those after it, even
one set right before it (`tools/run/webkit-probe/stencil-reference.html`: 300 frames of 300). One lamp
of Doom 3 stood dark by it. The backend's pass does it first and carries all its state over
(`Pass.beginAgain`); a reference of 0 is what a new pass has, so a pass without a stencil is left
whole. Draws by indices that stand are counted too: Safari turned at them in one frame of 300, and
which it has seen before is not ours to know. No browser is named: the first such pass asks the device
(`internal/long-pass.js`), passes are short until it has answered, and the report says what it said. A
pass that throws its depth away is left whole the first time, and stored after. To be removed, with
the question, once no Safari we support answers `forgotten`. *2026-12-25.*

**A362. DXT1, DXT3 and DXT5 are kept as ASTC 4x4 on a card with no BC, though alpha loses by it.**
Such a card, an iPhone's, had DXT3 and DXT5 as RGBA8, and Direct3D DXT1 as well: 293 MB of textures
in Doom 3's level against 98 on a Mac, reckoned from the texels by format, and a tab there is ended
at 1.7 GB; as ASTC 132. A DXT5 block has no bit to spare for ASTC's header, so nothing keeps it all:
colour stays within two steps of 255 where a block has one alpha and six elsewhere, alpha has four
steps in place of eight. Made pictures against BC3's own decode: colour 44 to 54 dB, a smooth alpha
45, one cut out exact, a normal kept in green and alpha 0.9 degrees further off on the mean (BC3
itself is 0.4 off its source). Doom 3's frames on SwiftShader, seven of one recording, 640x480,
against BC: 41 to 46 dB, the worst 32x32 part 30 to 36, side by side alike by eye; decoded to RGBA8
they were 48 to 53. What a texture holds is not guessed at: all go one way. DXT1's
fourth colour has no place in ASTC, and a texture with it is RGBA8. So is a volume or a
shared texture of Direct3D 10 and 11.
Not seen on a phone. *2026-12-25.*

**A349. The run's first program runs on the engine's thread at any concurrency.** With room for more
than one process (`concurrency` 2 or 4) every process had a worker, the first too, and the engine's
thread ran no program and was the system alone. A game that starts nothing then paid for a second
engine: loaded, compiled and kept beside the first for a child that never came. Now a worker comes
with the second process, and a run of one is the same threads and modules at 1, 2 and 4. Doom 3's
peak in Chrome, by turns, three runs and two: 784, 792 and 816 MiB at 1, 772 and 784 at 2. What it
gives up: beside a child the first program shares its thread with what the child asks of the run's
system, as with 1. A process is not moved once it runs. *2026-12-25.*

**A363. A run by the Rust alone keeps no translations, on the disk or in the run.** Unsaid,
`cork.config.store` is `null` under `emitRust: 'alone'`, and what the bundle had kept before is let
go of as the run opens the origin's store. Chrome, a game's second start to its level: 24 to 26 s
with a store and without; the engine's thread translates for 0.66 to 0.71 s without against 1.2 to
1.6, and the bottle holds 15 to 20 MB less of records. The price: a worker is busy for 8 s of that
start rather than 3, and 1 to 7 MB more wasm is held. Executors make their own translations too:
`vcthreads` on three took 1.73 and 1.86 s without a store, 1.92 and 1.95 with (Node, two runs each);
a game's were not measured. A process translates again what the one before it did, and is no
slower for it (`no-translation-store.md`). To be weighed on a phone before the store goes for good.
A `store` that is named is kept as before. *2026-12-26.*

**A364. SGDT, SIDT, SLDT, STR and SMSW answer a 64-bit program as Windows 7's kernel would, one
answer for the whole run.** They are not privileged there, and what looks for a virtual machine asks
them; until now they were no instruction in long mode. The bases (`0xfffff80000b95000` and `b95080`),
the limits (`0x7f`, `0xfff`), the task selector `0x40` and CR0 `0x80050033` are plausible values
(`SYSTEM_TABLES_64`, `cpuid.js`), not read from a Windows of ours: a program that holds them against
one machine's finds another. 32-bit code has its own set as before, CR0 with TS clear now, as the FPU
is the thread's. A register of 32 bits is written whole and memory a word, as a Xeon did on
2026-12-26. With UMIP, which later Windows turns on, a processor refuses them; no version of ours
does. Only the interpreters have them. *2026-12-26.*

**A366. A page's run is translated by the Rust alone, and a package has no other emitter.** Decided
once, at `createApp`'s entry (`process/cork-emitter.js`), as the pool, the engine's file, the store
and the run's processes all go by it: `emitRust: 'alone'` where the run has translation workers. The
emitter in JavaScript is the reference the Rust is held to, and is built in on request
(`--javascript-emitter`): for a run with no such worker by its own words (`worker: false`, `feed:
'slice'`), and one that names one of the few settings the Rust does not answer to (`JAVASCRIPT_ONLY`;
`cork-emitter.itest.js` tries every setting). The sources in Node use it for their tests' sake: with
the Rust forced on there, 775 runs of 965 of 32-bit programs ended before a worker had loaded, and
were green with nothing translated. cork by itself translates on the thread that calls it, and keeps
its own default. *2026-12-26.*

**A369. A `_locale_t` of a named locale is its page's, and the functions that take one mostly the
C locale's.** `_create_locale` describes a locale named by language, country and page as its
runtime does: the page, the longest character, each byte's class and case, the names. A program
compiled against the headers reads those in place. Of the functions given one, `_wcstombs_l`,
`_mbstowcs_l` and their `_s` forms convert by its page; the others answer as in the C locale - a
decimal point, English dates, order by number - and that is said as the object is made. `setlocale`
still takes "C" alone: it would turn every printf of the process. The names are the platform's
English ones, which part from Windows' in a few countries (Turkey, Korea). *2026-12-26.*

**A367. An ended thread's context is refused whole.** GetThreadContext and SetThreadContext of a
thread that has ended answer ERROR_GEN_FAILURE for its debug registers alone too, as for the
rest. Chosen by likeness: no test of Wine's says what Windows does there. *2026-12-25.*

**A368. A rich edit's formats are kept and answered, and not drawn.** What a program sets of
characters and paragraphs (EM_SETCHARFORMAT, EM_SETPARAFORMAT, EM_SETFONTSIZE) follows the text and is
answered back as Windows answers it, and the links of EM_AUTOURLDETECT are found; the control still
draws all its text in its one font, from the left. What an RTF stream says of formats is read past.
Each is said as a divergence. Drawing them takes lines of more than one height in the edit both
controls share. *2026-12-25.*

**A370. A file read in small pieces is read by the guest itself, from 16 to 64 KB of it in its memory.**
ReadFile, SetFilePointer, GetFileSize and their Ex forms were a call of the host each: The Sims 2
made 473 695 reads on its way to a house, 362 713 of 1 KB or less. An open handle, one that may
write too, has a window from its second read near another on (`kernel32/file-rows.js`); a read
whole in it and a seek within it are guest code (`file-guest.js`). Any write or cut of the file, by
any handle, empties the window; the host takes the file pointer back before it does anything with
the open. Her reads by size, a tenth of them, runs of 5 by turns in node: 1798 and 1805 ms before,
744 and 723 after, 32 bits; 2195 and 2339 before, 828 and 889 after, 64 bits. On Doom 3's demo the
host's own time in the two calls, two runs: 1824 ms before, 1173 and 1194 after (one before).

Of an open whose reads are far apart the guest has the pointer alone and seeks by itself, till a
second thread reads it. Given to that open too, two threads that look a record up through
one open ran at the same time for the first time, and 205 to 912 of 3,000 lookups met another thread's
(`archive-threads.itest.js`): a lookup there is a read of the host's, where Windows takes a microsecond.

What differs from the host's answers, and is left so: into a page made read-only the guest writes
(A248: every store of the program's does), where Windows and the host answer ERROR_NOACCESS - to
be looked at again when such a page refuses a store; and the bytes of the buffer past the count,
where another thread moved the pointer meanwhile, may be the window's - or another file's, where
its row went to one at that moment: a copy in between would cost every read as much again.

A window holds for as long as its file's change word stands (`filesystem/internal/change-words.js`):
each process lends 257 words of its own memory, 1 KB, and a change of a file by any process, under
any of its names, raises the word of its kind in all of them, once made and before its maker is
answered. A read that finds the word as it was is a read made before the change. The kinds are 256,
by a hash of where the file is kept: two files of one kind cost each other a visit to the host. The
Sims 2 has a second process and changes files some 200 000 times to her 470 573 reads, so a word a
drive would have stood still for none, and until these words she had one window in all. An open two
processes share the pointer of has no window, nor a file a view of the program's writes, nor any
where the memory is not the run's and another process is there. *2026-12-31.*

A window of 16 KB answered 7 in a hundred of Call of Duty 4's 10,677 reads: an archive's entry is a head of
30 bytes, a seek, and pieces of 9 to 12 KB, each of which filled a window for itself. One is 64 KB where a
read is of more than 4 KB or a second window follows the first, and there are 32 of them, made as they are
asked for and handed on, 2 MB at the most. Of a read by itself the guest has the file pointer alone, so a
seek is its own wherever it goes, of an open that no two threads share. The same pattern in node, 2,961 reads and 800 seeks: 2,959 reads
came to the host, 1,019 now, and no seek. *2027-01-02.*

**A371. The workers of a canvas end as the page says that it is over, or a second after it is off the
page.** A canvas gives its control to a worker once, so the worker outlives its program for the next
one in the same canvas (`host/create.js`). While it does, a browser's graphics process keeps its GPU
objects: `device.destroy()` lets go of the device and not of them, Safari's at the least, and an idle
worker collects nothing. A page that closes a game says `dispose({ canvas: 'over' })`; one that only
drops the canvas had ten seconds of it before, and has one now, as a canvas that is moved comes back
within a turn. *2026-12-31.*

**A372. CopyFile shares its source's bytes, and none is moved till one of the two files is written.**
The copy holds the pieces the store keeps the source in, or reads the bundle where it is still that
one's (`tree.js` `copyWithin`), as Windows clones blocks on a volume that can. So a copy is made
where the disk has no room for its bytes, and a later write of either file, one that makes it no
longer too, may be refused with ERROR_DISK_FULL, which on NTFS it never would be. A CopyFileEx with
a progress routine or a flag to cancel it, a copy between drives, and one of a session's own file
go by the bytes as before. *2026-12-31.*

**A373. An entry of a session is written beside the old one and moved over it, not through the
browser's stream.** WebKit writes a `createWritable` stream into its temporary folder, copies it over
the file in place at the close, and deletes it only when the stream was aborted: a Mac held 110 204 of
them, 110.9 GB, after three days, and a save cut short in that copy left half of a saved game. WebKitGTK
2.52.6: 20 closed streams of 2 MB left 20 files, 20 aborted ones none
(`tools/run/webkit-probe/write-drafts.html`). Its `move` is a rename, and Chrome's replaces a file as
well. In a worker the draft goes through a synchronous handle and leaves nothing outside; a page has
only the stream, whose copy WebKit still keeps, but the move makes the save whole there too. A draft of a
thread that was gone is dropped by a later run's first save, once an hour old, as another holder may be
writing a younger one. The installer keeps a bottle and a
layer the same way (`replacePlaced`), where each stream's copy was as large as the game. *2026-12-31.*

**A374. A Direct3D 7-9 draw with an index past its vertices, drawn in Rust, is drawn without the
primitives that name it.** Direct3D 9 leaves what such a vertex is undefined, and WebGPU lets a browser
drop the draw. Safari 26 drops every draw after it in the pass too and says nothing: 299 frames of 300
on a Mac (`tools/run/webkit-probe/index-order.html`, row d). A zero vertex in its place would need the
streams copied with room for one. Only a draw with such an index is made anew as a list; one longer
than half the arena of indices is left out and counted as undrawn. *2026-12-31.*

**A375. A lock of a render target does not wait for the GPU where the program never looks at it.**
Warcraft III locks its back buffer every frame to hold the GPU back and reads nothing of it: 3 439
locks, no page touched, unlocked 0.56 ms later, some 10 ms of a 31 ms frame waited for. Once a
program has waited so in 8 frames in a row its locks are given at once, and the GPU is asked at the
first touch of the pixels or before any other call of Direct3D's that comes under the lock
(`graphics/remote/given-locks.js`). What the lock was for is kept: its frames are held to one in
flight from then on, where three would be Direct3D's and a key press be shown later, unless the run
names a bound (`graphics.maxFrameLatency`). Of 32 locks given more than half touched, the rule is
off.

The host's touch is met in the region table, whatever way it reads (`memory/internal/first-touch.js`).
The program's is told without testing its reads: the pixels' address is given in one place, the
caller's structure, which has to lie on its stack, and the calling thread is run an instruction at
a time from there on. Once a general register holds an address of the range, or an instruction moves
memory past them, or 5 000 have run, the lock is made as any is, before the thread goes on
(`cpu/internal/watched-thread.js`): no other thread can have the address sooner. Nor where its slice
ends first and another executor may take it: the lock is made then, by reasoning alone, as no test
fails without it.

What is left: a thread that kept the address from an earlier lock and is told of this one with no
call, by a word in memory, sees what the memory held before. So does a pointer kept past the
unlock, of which Windows promises nothing. Direct3D 8 and 9 in a graphics worker, a thread on the
process's own executor; elsewhere a lock waits as ever. *2027-01-01.*

**A377. Temporary: a vertex texture read in Direct3D 9 in Rust takes the level it names, without
the sampler's MIPMAPLODBIAS.** Windows adds the bias to a `texldl` of a vertex shader as to one of a
pixel shader, and the renderer in JavaScript does. The pixel's constants carry the bias in Rust; the
vertex's have no place for one yet, and no program met so far sets one on the samplers of a vertex
shader (257 to 260). It stands until the vertex constants carry it. *2027-01-01.*

**A378. Each program has an engine's thread of its own; the canvas is with the page's graphics
worker.** One that played program after program kept the memory of those before by whatever its heap or
its compiled code held: V8 inlines a call of an instance into a function that outlives the run, and a
registry of finalizers holds what it is told. A holder let go of at a time changed nothing while one
was left, and a tab had two or three games' memory. So the worker ends at `dispose()` and the next
program gets another (`host/create.js`), once the thread of the one before is known to be over by a
lock it held (`host/engine-life.js`), as it has the origin's files open until then. The graphics
worker, which has the canvas for good, is opened by the page and handed to each engine by a port
(`host/page-graphics.js`); an engine that fails leaves the canvas whole. It costs a second program
its warm code: where the same engine was ready in 0.24-0.30 s in Chrome and 0.38-0.47 in WebKit, the
next takes 0.76-0.91 and 1.23-1.36 (the Doom 3 demo, a stand with no GPU, two starts an arm). It is
opened as the one before begins to end, and was 1.0 and 1.6-1.9 where it came after. Opened ahead it
is 11 to 26 MB, and is ended after a minute without a program.
What stays as it was: an engine that shows the frames itself has the canvas, and plays the next
program too, `codeCount`'s registry (`cork/src/runtime/modules.js`) holding the run before. That is
said in the console. An engine that hangs answers no `dispose()`, as before. *2027-01-01.*

**A379. A Direct3D 10 or 11 shader whose bytecode is damaged is refused whole by the core in Rust.** A
stream that ends within an instruction, an instruction without an operand it needs, a block left open,
or more than 4,096 registers of a kind: `d3d10-core` translates none of it. The translator in
JavaScript writes down what it can, "undefined" among it, and the GPU refuses the module later. Either
way what the shader was for is not drawn; refused at once, it is said by the one that read it.
*2027-01-01.*

**A380. Temporary: two threads that read one FILE while its bytes are on their way may be given the
same ones.** Windows holds the stream's lock for the whole of `fread`, so the second call waits for
the first. Here a call whose bytes are not in yet waits with no lock held, and another of the same
stream begins at the same place; both move it on, so as much is then passed over. Nothing of it
shows where the bytes are here: a read the guest answers, or the host at once, takes its place
alone (`msvcrt/stream-rows.js`). It stands until the host's calls of a stream wait for one another.
*2027-01-01.*

**A381. A sampler of Direct3D 9 in a model 4 shader is paired with the texture its state names, or with
one of its own name and number.** With `D3DCOMPILE_ENABLE_BACKWARDS_COMPATIBILITY` the compiler takes
`tex2D` and its kin in models 4 and 5, each as the method of the pair (`tex2Dlod` as `SampleLevel`),
and without the flag refuses them as Microsoft's does (X3523). What its documentation does not say is
what the shader then binds: here `sampler s = sampler_state { Texture = <t>; }` binds `t` and `s`, and
a sampler with no texture binds a texture named `s` too, at the number its register gives where no
other texture has it. A program that finds both by name, or by the number Direct3D 9 had, gets what it
asked for. To be held to the library's own blobs once a program brings one. *2027-01-01.*

**A382. What says nothing may come back from the GPU as another that says the same.** A texture of a
format the GPU has not is kept in a wider one (`d3d10-core/texels.rs`), and a copy of it the program
maps is read out of that: the fourth byte of B8G8R8X8, which Direct3D leaves unused, comes back as 255,
and -32768 of a signed sixteen-bit channel as -32767, as both are -1.0. The device in JavaScript
answers so of what the GPU drew, and with the program's own bytes of what it did not. *2027-01-01.*

**A383. Temporary: VirtualQuery tells of a thread's stack as given whole, with no guard and no
reserve.** Windows gives a stack's top pages, one guard page under them and the rest reserved, and
StackLimit in the thread block moves down as it grows; here every page of the reserve is given and
writable from the start, and StackLimit is its lowest. A program that finds a stack's end by walking
down while pages are writable (Boehm's collector) finds the right one; one that looks for the guard
page, or counts what of a stack is given, does not. It stands until a push that touches a guard page
can be told (A285), and goes with that. *2027-01-01.*

**A384. Temporary: `VirtualAlloc` with no address places a block where it fits best, not lowest.** Windows
gives the lowest free address that holds it. Here the heap's spans are kept by size and the smallest
class that has one is taken (`heap.js` `fit`; the lowest only from 256 MiB on), so a small block goes
into a hole between two reservations, 0x50240000 in a test, while all below is free. What it risks: a
program that gives an address back and asks for it again is refused (`ERROR_INVALID_ADDRESS`) where
another thread's block went there meanwhile, as `pages-given-zero.itest.js` met it twice in 21
runs of one seed; and a protection or a loader that counts on low addresses finds others. To be
settled: the lowest fit for what `VirtualAlloc` places, the heap's own blocks staying by size, held
against Wine's kernel32:virtual and against what a take costs once there are thousands of holes.
*2027-01-01.*

**A385. A run does not outlive the leaving of its page.** The page's `pagehide` destroys the run's
GPU device whether or not the browser keeps the page to come back to (`persisted`): it tells of no
end after that one, and a browser's graphics process may hold hundreds of megabytes for a game
nobody sees. A page brought back is told `page-left` and its program is started again, where it went
on before; what it had not saved is lost, as with a page closed. *2026-12-31.*

**A386. An empty queue's PeekMessage is answered in the guest by default.** A word of the thread's says
its queue is empty till something is posted, or till its timer is due, and PeekMessage reads it with
no call into the host (`win32.userWords`, its last name to be given by default). Call of Duty 4, two
pairs of runs: its second executor asks the host 1,500 times for 17,200 and waits 13.7 and 13.6 s for 17.7
and 16.3, at the same frames a second (22.7 and 22.1, 21.3 and 22.6). Keys, mouse moves and clicks came
in full and in order, by hand. *2027-01-02.*

**A387. What GDI draws is drawn in Rust alone, whatever `graphics.rust` says.** The crate
(`graphics/gdi/raster-rust`) draws every call of a device context that has pixels; gdi32 keeps the
handles, the mapping, the regions, the paths and the metafiles, and the browser's canvas the letters'
coverage. The JavaScript is in `graphics/gdi/reference`, for the tests to compare with, and in no
package. What the crate refuses - a coordinate past 2^52, a flood over more than 238 million pixels -
is not drawn by another way: it is said as a loss. Where the two differed and Windows is known, the
crate answers as Windows does: `PatBlt` of an extent below zero draws, a pixel off the screen has no
colour, and an icon widens a context's bounds. *2027-01-02.*

**A388. Direct3D 7 to 9 are drawn in Rust or not at all.** With the graphics worker, and without one on
the program's own thread by the same player (`remote/direct3d-here.js`). Where the Rust does not load,
or does not take a device, the run says so and the program's library or device fails: going on in
JavaScript kept a second renderer of 645 KB in every package, for a case no run has met. That renderer
stays in the tree, where the gates compare the two and `graphics.rust: false` still chooses it. Lost
with it: DXT kept as ASTC on a card with no BC (A362 holds for OpenGL alone),
`driverRules: 'current'`, which is said where asked for, and the dump of a frame's draws.
*2027-01-02.*

**A397. A write through the C runtime to a pipe of CreatePipe's does not wait for its reader.** `_write` and
`fwrite` on a descriptor made of the pipe's handle queue all their bytes, past the pipe's size, where
Windows waits until the reader has taken enough. The runtime's writes answer at once by what they stored,
in every road of its output; a program sees only that a writer runs ahead, and the bytes waiting are the
run's memory. WriteFile on the same handle waits as there. *2027-01-02.*

**A391. Direct3D 10 and 11 are drawn in Rust or not at all.** As Direct3D 7 to 9 are (A388), with the
graphics worker and without one. The renderer in JavaScript, 268 KB of a package, is the gates'
reference and in no package. What the core has not is a loss each time it is asked for, and the call
is left out. Lost with it: DXT kept as ASTC on a card with no BC, where its textures are texels and
take more memory (how much was not measured).
*2027-01-02.*

**A389. The pixels of pictures are counted in Rust alone; their files are still read in JavaScript.**
D3DX's texels, WIC's conversions, scaling, turning and palettes, and GDI+'s, go to one crate
(`win32/images-rust`), and the JavaScript before it is the tests' reference, in no package. PNG, JPEG,
GIF and TIFF are parsed and unpacked by `media/internal`, which the crate has not. A grey averaged to
the very middle of two may fall to the other of them than before: it goes through the sRGB curve and
back, whose last bit is the machine's. *2027-01-02.*

**A390. DirectDraw's objects and blits are the crate's alone.** Surfaces, palettes, clippers and every
pixel of Blt and BltFast are in Rust (`d3d-device-rust`, `dd_*`), with no JavaScript kept in any package to
fall back on: it is the gates' reference. 16,384 objects of a process and 16 locks of a surface at once are
the most, and a program past them is refused as for want of memory, said as a loss: no program has met
either. Where the two part, in the JavaScript's mistakes, is in `directdraw-rust.md`.
*2027-01-02.*

**A392. A thread proved to do nothing but wait for another's write waits, as by a call.** A loop of
three instructions round a word, in a thread above the one that is to write it, ran its turns out
while the writer stood ready, and that one ran only as one passed over for four seconds; with both on
the second executor alone it did not end in twenty. On Windows' second processor both run at once. So
at the end of a turn run out beside a ready thread up to 24 instructions more are run one by one
(`still-loop.js`): back at the same one with the same registers and flags, nothing written, no clock
read, no call, no x87 or vector work, the loop can end by another's write alone. The thread is then
blocked until any other had a turn, and looked at before its next. It is a proof and no share of time:
one that computes is never taken for it, at any priority, and is looked at once in 32 turns. A `cmpxchg`
that found another value, an `xchg` or a `lock bts` that wrote back what was there changed nothing; a
plain store counts as a write though it be of the same value. On another executor than the process's
own the look is that executor's, made only while a thread waits for one. Left as they were: a loop that
calls, as a call writes the stack, and a thread inside a routine of ours that runs unbroken. **A known
limit:** one that reads the time as it looks (`rdtsc`) comes round changed, so nothing is proved, and it
holds the thread below it for the four seconds still. *2027-01-02.*

**A393. On a GPU that filters no 32-bit floats, normalised textures of sixteen bits are kept in half
floats.** Direct3D 10 has every card sample R16_UNORM and its like through a filter. Such a GPU samples
its own sixteen-bit formats unfiltered alone, and 32-bit floats as well, so what was kept in either read
as an empty texture. Halves it filters, and they hold eleven bits of the sixteen: a texture read back
there is the nearest half's, not the program's own code. Where 32-bit floats are filtered, as on a
desktop, each code is whole. *2027-01-02.*

**A395. D3DX's spherical harmonics turned or multiplied in place are as out of place.** Windows'
D3DXSHRotate (orders 2 and 3), D3DXSHRotateZ and D3DXSHMultiply read coefficients they have already
written when the output is an input (the values Wine's d3dx9 math test holds), and the SDK says nothing
of it. Here the inputs are read first, so the answer is the rotation or the product: a program that
turns its light in place gets the light turned. *2027-01-02.*

**A396. ID3DX10Font's text lies in the viewport's pixels, and is blended when it has no sprite.** The
SDK does not say where DrawText puts a glyph on a Direct3D 10 device, nor under which blend state.
Here a pixel of the rectangle is a pixel of the first viewport, through the sprite's own view and
projection, which a program that draws text leaves the identity. With the program's sprite the blend
state is the program's, as for every sprite; with none the font's own blends by alpha and puts back
all it set, since text drawn without would be white boxes. *2027-01-02.*

**A398. A call that makes a Direct3D object writes over the stack below its caller, as Windows' does.**
On Windows such a method goes down through the runtime into the driver on the caller's own stack, and what
lay there is gone; ours are answered outside the program and left all of it. A program that reads a local it
never set meets the difference: 3DMark2001's DOT3 test hands its driver three arrays of eight and fills two
of each, and the third was the 3 a call of long before had left there, taken for a texture matrix there is
none of, so it read address 0x80 and ended. So the kilobyte below the call is zeroed (`usesStack`) by what
makes an object or asks the card about its states - `Create...` and `ValidateDevice`, of every Direct3D -
and never past the stack's end. Zeros are our choice: what Windows leaves there is of no one value and was
not measured. The calls a frame is made of do not do it. *2027-01-02.*
