/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Two busy threads over one library's code, each held to a processor of its own, as a game's
 * main and worker threads run one engine. argv[1] is `sqlite` or `lua`, argv[2] the rounds,
 * argv[3] how the second thread's work lies to the first's:
 *   same     the same tasks in the same order
 *   turned   the same tasks, begun half way round
 *   apart    three tasks each, of which they share two
 * Each task answers a number that does not depend on the thread, and the program ends in an
 * error where two answers to one task differ. The tasks are this file's: what a game's threads
 * share was not measured.
 */

#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "sqlite3.h"
#include "lua.h"
#include "lualib.h"
#include "lauxlib.h"

#define TASKS 4

static const char *const SQL[TASKS] = {
    "CREATE TABLE a(k INTEGER PRIMARY KEY, v INT, t TEXT);"
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500)"
    " INSERT INTO a SELECT i, i*7919%1009, printf('row %d of it', i*31%977) FROM n;"
    "SELECT sum(v)+count(DISTINCT t) FROM a; DROP TABLE a;",
    "CREATE TABLE b(k INT, v INT); CREATE INDEX bk ON b(k);"
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1200)"
    " INSERT INTO b SELECT i*17%601, i FROM n;"
    "SELECT sum(x.v*y.v%97) FROM b x JOIN b y ON x.k=y.k WHERE x.v<400; DROP TABLE b;",
    "CREATE TABLE c(t TEXT);"
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500)"
    " INSERT INTO c SELECT upper(hex(i*2654435761)) FROM n;"
    "SELECT sum(length(replace(t,'3','xyz'))+instr(t,'F')) FROM c WHERE t LIKE '%1%'"
    " ORDER BY t; DROP TABLE c;",
    "CREATE TABLE d(k INTEGER PRIMARY KEY, v INT);"
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500)"
    " INSERT INTO d SELECT i, i%13 FROM n;"
    "UPDATE d SET v=v*3+1 WHERE k%5=2; DELETE FROM d WHERE v>30;"
    "SELECT sum(s) FROM (SELECT v, sum(k) s FROM d GROUP BY v HAVING count(*)>3 ORDER BY s DESC);"
    " DROP TABLE d;",
};

static const char *const LUA[TASKS] = {
    "local t={} local x=7 for i=1,3000 do x=(x*16807)%2147483647 t[i]=x%5000 end"
    " table.sort(t,function(a,b) return a>b end) local s=0"
    " for i=1,#t,3 do s=(s*31+t[i])%1000003 end return s",
    "local s=0 for i=1,700 do local w=string.format('%05d-%x',i*37,i*i)"
    " for a in w:gmatch('%d+') do s=s+#a end s=s+(w:gsub('%x','z')):byte(-1) end return s",
    "local function node(d) if d==0 then return {v=1} end return {l=node(d-1),r=node(d-1),v=d} end"
    " local function sum(n) if not n then return 0 end return n.v+sum(n.l)+sum(n.r) end"
    " local s=0 for i=1,6 do s=s+sum(node(8)) end return s",
    "local P={} P.__index=P function P.new(x,y) return setmetatable({x=x,y=y},P) end"
    " function P:step(d) self.x=self.x+self.y*d self.y=self.y-self.x*d end"
    " local p={} for i=1,60 do p[i]=P.new(i,1/i) end"
    " for n=1,60 do for i=1,60 do p[i]:step(0.01) end end"
    " local s=0 for i=1,60 do s=s+math.floor(p[i].x*100)+math.floor(p[i].y*100) end return s",
};

static int useLua, rounds;
static volatile LONG answers[TASKS], known[TASKS], wrong;

static int last(void *into, int columns, char **values, char **names)
{
    (void)columns;
    (void)names;
    *(int *)into = values[0] ? atoi(values[0]) : -1;
    return 0;
}

static int runTask(int task, sqlite3 *db, lua_State *lua)
{
    int answer = 0;
    if (db && sqlite3_exec(db, SQL[task], last, &answer, 0) != SQLITE_OK)
        ExitProcess(3);
    if (lua)
    {
        if (luaL_dostring(lua, LUA[task]))
            ExitProcess(4);
        answer = (int)lua_tonumber(lua, -1);
        lua_settop(lua, 0);
    }
    return answer;
}

/* The tasks of each thread, -1 for none. */
static int plan[2][TASKS] = { { 0, 1, 2, 3 }, { 0, 1, 2, 3 } };

static DWORD WINAPI work(void *which)
{
    const int *mine = plan[(INT_PTR)which];
    sqlite3 *db = 0;
    lua_State *lua = 0;
    if (useLua)
    {
        lua = luaL_newstate();
        luaL_openlibs(lua);
    }
    else if (sqlite3_open(":memory:", &db) != SQLITE_OK)
        ExitProcess(3);
    for (int round = 0; round < rounds; round++)
        for (int i = 0; i < TASKS; i++)
        {
            int task = mine[i];
            if (task < 0)
                continue;
            int answer = runTask(task, db, lua);
            if (!InterlockedCompareExchange(&known[task], 1, 0))
                InterlockedExchange(&answers[task], answer), InterlockedExchange(&known[task], 2);
            else if (known[task] == 2 && answers[task] != answer)
                InterlockedExchange(&wrong, 1 + task);
        }
    if (lua)
        lua_close(lua);
    if (db)
        sqlite3_close(db);
    return 0;
}

int main(int count, char **args)
{
    useLua = count > 1 && strcmp(args[1], "lua") == 0;
    rounds = count > 2 ? atoi(args[2]) : 10;
    if (count > 3 && strcmp(args[3], "turned") == 0)
        for (int i = 0; i < TASKS; i++)
            plan[1][i] = (i + TASKS / 2) % TASKS;
    if (count > 3 && strcmp(args[3], "apart") == 0)
        plan[0][3] = plan[1][0] = -1;
    HANDLE threads[2];
    for (INT_PTR i = 0; i < 2; i++)
    {
        threads[i] = CreateThread(0, 0, work, (void *)i, CREATE_SUSPENDED, 0);
        SetThreadAffinityMask(threads[i], (DWORD_PTR)1 << i);
    }
    ResumeThread(threads[0]);
    ResumeThread(threads[1]);
    WaitForMultipleObjects(2, threads, TRUE, INFINITE);
    printf("%d %d %d %d\n", (int)answers[0], (int)answers[1], (int)answers[2], (int)answers[3]);
    return wrong ? 10 + wrong : 0;
}
