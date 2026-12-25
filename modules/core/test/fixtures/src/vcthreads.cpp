/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * The threads of Visual C++ 2013's C++ library as its headers call it, at both
 * widths: a thread made, joined and detached; a mutex by how it was made; a
 * condition variable that is signalled, runs out of time, wakes everyone; what is
 * done as a thread ends; a call made once; the pad std::thread starts through; and
 * four threads that count under one mutex, none of their steps lost; and what the
 * library throws where one of these fails.
 */

#include "rt.h"

typedef __SIZE_TYPE__ size;
static int same(const char *one, const char *other)
{
    while (*one && *one == *other)
        one++, other++;
    return *one == *other;
}

struct xtime { long long sec; long nsec; };
struct Thrd { void *handle; unsigned long id; };
struct Mutex { unsigned flags; void *room[sizeof(void *) == 8 ? 7 : 8]; unsigned owner, count; };
typedef Mutex *Mtx;
typedef void *Cnd;

extern "C" {
#ifdef _WIN64
/* What the C runtime's static library would have given; nothing reads it. */
extern const void *type_info_vftable[2] __asm__("??_7type_info@@6B@");
const void *type_info_vftable[2] = { 0, 0 };
#endif
__declspec(dllimport) int __cdecl _Thrd_create(Thrd *, int (__cdecl *)(void *), void *);
__declspec(dllimport) int __cdecl _Thrd_join(Thrd, int *);
__declspec(dllimport) int __cdecl _Thrd_detach(Thrd);
__declspec(dllimport) int __cdecl _Thrd_equal(Thrd, Thrd);
__declspec(dllimport) int __cdecl _Thrd_lt(Thrd, Thrd);
__declspec(dllimport) void __cdecl _Thrd_sleep(const xtime *);
__declspec(dllimport) void __cdecl _Thrd_yield(void);
__declspec(dllimport) int __cdecl _Mtx_init(Mtx *, int);
__declspec(dllimport) void __cdecl _Mtx_destroy(Mtx *);
__declspec(dllimport) int __cdecl _Mtx_lock(Mtx *);
__declspec(dllimport) int __cdecl _Mtx_trylock(Mtx *);
__declspec(dllimport) int __cdecl _Mtx_unlock(Mtx *);
__declspec(dllimport) int __cdecl _Mtx_current_owns(Mtx *);
__declspec(dllimport) int __cdecl _Cnd_init(Cnd *);
__declspec(dllimport) void __cdecl _Cnd_destroy(Cnd *);
__declspec(dllimport) int __cdecl _Cnd_wait(Cnd *, Mtx *);
__declspec(dllimport) int __cdecl _Cnd_timedwait(Cnd *, Mtx *, const xtime *);
__declspec(dllimport) int __cdecl _Cnd_signal(Cnd *);
__declspec(dllimport) int __cdecl _Cnd_broadcast(Cnd *);
__declspec(dllimport) void __cdecl _Cnd_register_at_thread_exit(Cnd *, Mtx *, int *);
__declspec(dllimport) void __cdecl _Cnd_do_broadcast_at_thread_exit(void);
__declspec(dllimport) void __cdecl _Call_onceEx(int *, void (__cdecl *)(void *), void *);
__declspec(dllimport) int __cdecl xtime_get(xtime *, int);
__declspec(dllimport) int __cdecl _Xtime_diff_to_millis2(const xtime *, const xtime *);
__declspec(dllimport) unsigned long __stdcall GetCurrentThreadId(void);
/* It answers a structure, eight bytes in EDX:EAX at 32 bits. */
#ifdef _WIN64
__declspec(dllimport) Thrd *__cdecl _Thrd_current(Thrd *);
static Thrd current() { Thrd thread; return *_Thrd_current(&thread); }
#else
__declspec(dllimport) unsigned long long __cdecl _Thrd_current(void);
static Thrd current()
{
    unsigned long long both = _Thrd_current();
    Thrd thread = { (void *)(unsigned)both, (unsigned long)(both >> 32) };
    return thread;
}
#endif
}

struct _Thrd_imp_t;
namespace std {
class exception
{
public:
    virtual ~exception() { }
    virtual const char *what() const { return text; }
    const char *text;
    bool owned;
};
class runtime_error : public exception { };
struct string { char text[16]; size length, capacity; ~string() { } };
class error_category;
struct error_condition { int value; const error_category *category; };
struct error_code { int value; const error_category *category; };
class error_category
{
public:
    virtual ~error_category() { }
    virtual const char *name() const = 0;
    virtual string message(int) const = 0;
    virtual error_condition default_error_condition(int) const = 0;
    virtual bool equivalent(int, const error_condition &) const = 0;
    virtual bool equivalent(const error_code &, int) const = 0;
};
class system_error : public runtime_error { public: error_code code; };
__declspec(dllimport) void __cdecl _Throw_Cpp_error(int);
__declspec(dllimport) void __cdecl _Throw_C_error(int);

class __declspec(dllimport) _Pad
{
public:
    _Pad();
    ~_Pad();
    void _Launch(_Thrd_imp_t *);
    void _Release();
    virtual unsigned _Go() = 0;
    Cnd condition;
    Mtx mutex;
    bool launched;
};
}

enum { PLAIN = 1, TRY = 2, RECURSIVE = 0x100, THREADS = 4, ROUNDS = 5000 };

static Mtx mutex;
static Cnd condition;
static int waiting, woken, ready, total, once, made;
static volatile int inside, crowded;

static int __cdecl answer(void *id)
{
    *(unsigned long *)id = current().id;
    return 0x42;
}

static int __cdecl count(void *)
{
    for (int round = 0; round < ROUNDS; round++)
    {
        _Mtx_lock(&mutex);
        if (inside++)
            crowded = 1;
        total++;
        inside--;
        _Mtx_unlock(&mutex);
    }
    return 0;
}

static int __cdecl sleeper(void *)
{
    _Mtx_lock(&mutex);
    waiting++;
    while (!ready)
        _Cnd_wait(&condition, &mutex);
    woken++;
    _Mtx_unlock(&mutex);
    return 0;
}

static void __cdecl make(void *rounds)
{
    /* Long enough for the other threads to come and find it running. */
    for (int round = 0; round < *(int *)rounds; round++)
        _Thrd_yield();
    made++;
}

static int tries;
static void __cdecl failOnce(void *)
{
    if (++tries == 1)
        throw tries;
}

static int __cdecl onceEach(void *seen)
{
    int rounds = 50;
    _Call_onceEx(&once, make, &rounds);
    *(int *)seen = made;
    return 0;
}

static int __cdecl leaving(void *done)
{
    _Mtx_lock(&mutex);
    _Cnd_register_at_thread_exit(&condition, &mutex, (int *)done);
    _Cnd_do_broadcast_at_thread_exit();
    return _Mtx_current_owns(&mutex);
}

/* The looks of a thread that waits for a word another sets as it ends. */
static int __cdecl waitsFor(void *word)
{
    _Mtx_lock(&mutex);
    waiting++;
    while (!*(volatile int *)word)
        _Cnd_wait(&condition, &mutex);
    _Mtx_unlock(&mutex);
    return 0;
}

/* What std::thread's constructor does: the argument is copied, then its creator told. */
class Launch : public std::_Pad
{
public:
    unsigned _Go()
    {
        int copied = argument;
        _Release();
        result = copied + 1;
        return 0;
    }
    int argument;
    static int result;
};
int Launch::result;

static void waitForSleepers(int wanted)
{
    for (;;)
    {
        _Mtx_lock(&mutex);
        int now = waiting;
        _Mtx_unlock(&mutex);
        if (now == wanted)
            return;
        _Thrd_yield();
    }
}

static void mutexes()
{
    static const struct { int flags; int again; } kinds[] = {
        { 0, 3 }, { PLAIN, 0 }, { TRY, 3 }, { RECURSIVE, 0 }, { PLAIN | TRY, 3 },
        { PLAIN | RECURSIVE, 0 } };
    int good = 1;
    for (unsigned kind = 0; kind < sizeof kinds / sizeof *kinds; kind++)
    {
        Mtx one;
        int again = kinds[kind].again;
        good &= _Mtx_init(&one, kinds[kind].flags) == 0 && one->owner == ~0u && one->count == 0;
        good &= _Mtx_lock(&one) == 0 && one->owner == GetCurrentThreadId() && one->count == 1;
        good &= _Mtx_trylock(&one) == again && one->count == (again ? 1u : 2u);
        if (!again)
            _Mtx_unlock(&one);
        good &= _Mtx_lock(&one) == again && one->count == (again ? 1u : 2u);
        if (!again)
            _Mtx_unlock(&one);
        _Mtx_unlock(&one);
        good &= one->owner == ~0u && one->count == 0;
        _Mtx_destroy(&one);
    }
    check("a mutex taken again by its owner, by how it was made", good);
}

extern "C" void mainCRTStartup(void)
{
    Thrd threads[THREADS];
    unsigned long id = 0;
    int code = 0;
    xtime before, after;

    check("a thread is made", _Thrd_create(threads, answer, &id) == 0);
    check("and joined, with its answer", _Thrd_join(threads[0], &code) == 0 && code == 0x42);
    check("under the id it was given", id == threads[0].id && id != GetCurrentThreadId());
    check("a joined thread is nobody's to detach", _Thrd_detach(threads[0]) == 4);
    check("one that runs is", _Thrd_create(threads, answer, &id) == 0
        && _Thrd_detach(threads[0]) == 0);
    Thrd small = { (void *)8, 1 }, large = { (void *)4, 2 };
    check("threads compare by id", _Thrd_equal(small, small) && !_Thrd_equal(small, large)
        && _Thrd_lt(small, large) && !_Thrd_lt(large, small));

    mutexes();
    _Mtx_init(&mutex, PLAIN);
    _Cnd_init(&condition);
    for (int each = 0; each < THREADS; each++)
        _Thrd_create(&threads[each], count, 0);
    for (int each = 0; each < THREADS; each++)
        _Thrd_join(threads[each], 0);
    check("four threads count under one mutex", total == THREADS * ROUNDS);
    check("one at a time", !crowded);

    xtime_get(&before, 1);
    after = before;
    after.nsec += 50000000;
    _Mtx_lock(&mutex);
    code = _Cnd_timedwait(&condition, &mutex, &after);
    check("a wait nobody ends runs out of time, the mutex its own again",
        code == 2 && _Mtx_current_owns(&mutex) && mutex->count == 1);
    _Mtx_unlock(&mutex);
    xtime_get(&after, 1);
    check("when it said", _Xtime_diff_to_millis2(&after, &before) >= 50);

    for (int each = 0; each < THREADS; each++)
        _Thrd_create(&threads[each], sleeper, 0);
    waitForSleepers(THREADS);
    _Mtx_lock(&mutex);
    ready = 1;
    _Mtx_unlock(&mutex);
    _Cnd_broadcast(&condition);
    for (int each = 0; each < THREADS; each++)
        _Thrd_join(threads[each], 0);
    check("a broadcast wakes everyone", woken == THREADS);

    waiting = woken = ready = 0;
    _Thrd_create(threads, sleeper, 0);
    waitForSleepers(1);
    _Mtx_lock(&mutex);
    ready = 1;
    _Mtx_unlock(&mutex);
    _Cnd_signal(&condition);
    _Thrd_join(threads[0], 0);
    check("a signal wakes one", woken == 1);

    int done = 0;
    _Thrd_create(threads, leaving, &done);
    _Thrd_join(threads[0], &code);
    check("a thread that ends lets go of what it registered", done == 1 && code == 0
        && _Mtx_trylock(&mutex) == 0);
    _Mtx_unlock(&mutex);
    for (int round = 0; round < 300; round++)
    {
        int word = 0;
        _Thrd_create(&threads[0], waitsFor, &word);
        _Thrd_create(&threads[1], leaving, &word);
        _Thrd_join(threads[1], 0);
        _Thrd_join(threads[0], 0);
    }
    check("whoever waits for that is woken, however they meet", true);
    _Mtx_lock(&mutex);
    _Mtx_unlock(&mutex);

    int seen[THREADS];
    for (int each = 0; each < THREADS; each++)
        _Thrd_create(&threads[each], onceEach, &seen[each]);
    code = 1;
    for (int each = 0; each < THREADS; each++)
    {
        _Thrd_join(threads[each], 0);
        code &= seen[each] == 1;
    }
    check("a call is made once, and done for whoever asked", made == 1 && once == 1 && code);

    int failing = 0, thrown = 0;
    try { _Call_onceEx(&failing, failOnce, 0); }
    catch (int which) { thrown = which; }
    check("what a call throws reaches its caller", thrown == 1);
    check("which leaves it not made", failing == 0);
    _Call_onceEx(&failing, failOnce, 0);
    check("and the next caller makes it", tries == 2 && failing == 1);

    {
        Launch pad;
        pad.argument = 41;
        pad._Launch((_Thrd_imp_t *)threads);
        pad.argument = 0;
        check("a pad's thread has its arguments before its creator goes on", pad.launched);
        _Thrd_join(threads[0], 0);
        check("and runs with them", Launch::result == 42);
    }
    std::_Throw_C_error(0);
    int caught = 0;
    try { std::_Throw_C_error(3); }
    catch (const std::runtime_error &error)
    {
        const std::error_code &busy = ((const std::system_error &)error).code;
        std::error_condition is = busy.category->default_error_condition(busy.value);
        caught = same(error.what(), "device or resource busy: device or resource busy") && busy.value == 16
            && same(busy.category->name(), "generic") && is.value == 16
            && is.category == busy.category && busy.category->equivalent(16, is)
            && busy.category->equivalent(busy, 16) && !busy.category->equivalent(11, is)
            && !busy.category->equivalent(busy, 11);
    }
    check("a lock that is busy throws a system_error, its code whole", caught);
    try { std::_Throw_Cpp_error(5); }
    catch (const std::system_error &error)
    {
        std::string text = error.code.category->message(error.code.value);
        std::string small = error.code.category->message(4);
        caught = error.code.value == 36 && text.length == 29 && text.capacity >= 29
            && same(*(const char **)text.text, "resource deadlock would occur")
            && small.length == 11 && small.capacity == 15 && same(small.text, "interrupted");
    }
    check("and one that would never come, its message a string", caught == 1);
    _Cnd_destroy(&condition);
    _Mtx_destroy(&mutex);
    ExitProcess((unsigned)failures);
}
