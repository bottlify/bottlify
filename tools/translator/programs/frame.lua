-- A game's script frame, for translator-bench.mjs: things with state and methods thinking,
-- moving and meeting in a grid, events by name, a list sorted by distance, a line of text.
--     lua frame.lua FRAMES
-- It prints a checksum: the same on every translator.
local frames = tonumber(arg and arg[1]) or 100
local seed = 12345
local function random(n)
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed % n
end

local Thing = {}
Thing.__index = Thing
local kinds = { "guard", "hound", "crate", "door", "light" }
local handlers = {}
local grid = {}
local total = 0

local function cell(x, y) return math.floor(x / 8) * 64 + math.floor(y / 8) end

function Thing.new(id)
  local self = setmetatable({ id = id, kind = kinds[id % 5 + 1], x = random(512), y = random(512),
    vx = random(5) - 2, vy = random(5) - 2, health = 100, state = "idle", timer = random(20) },
    Thing)
  return self
end

local think = {
  idle = function(self) if self.timer <= 0 then self.state, self.timer = "walk", 10 + random(20) end end,
  walk = function(self)
    self.x = (self.x + self.vx) % 512
    self.y = (self.y + self.vy) % 512
    if self.timer <= 0 then self.state, self.timer = "look", 5 end
  end,
  look = function(self)
    for _, other in ipairs(grid[cell(self.x, self.y)] or {}) do
      if other ~= self and other.health > 0 then
        handlers.hurt(other, 1 + (self.id + other.id) % 7, self)
        self.state, self.timer = "walk", 8
        return
      end
    end
    if self.timer <= 0 then self.state, self.timer = "idle", random(15) end
  end,
}

function Thing:think()
  self.timer = self.timer - 1
  think[self.state](self)
end

handlers.hurt = function(self, by, from)
  self.health = self.health - by
  if self.health <= 0 then handlers.died(self, from) end
end
handlers.died = function(self, from)
  total = (total + self.id * 31 + from.id) % 1000003
  self.health, self.x, self.y = 100, random(512), random(512)
end

local things, near = {}, {}
for id = 1, 400 do things[id] = Thing.new(id) end
local function closer(a, b)
  if a.d ~= b.d then return a.d < b.d end
  return a.id < b.id
end

for frame = 1, frames do
  for key in pairs(grid) do grid[key] = nil end
  for i = 1, #things do
    local thing = things[i]
    local at = cell(thing.x, thing.y)
    local list = grid[at]
    if list then list[#list + 1] = thing else grid[at] = { thing } end
  end
  for i = 1, #things do things[i]:think() end
  local px, py, count = frame % 512, (frame * 3) % 512, 0
  for i = 1, #things do
    local dx, dy = things[i].x - px, things[i].y - py
    local d = math.sqrt(dx * dx + dy * dy)
    if d < 120 then
      count = count + 1
      near[count] = { d = d, id = things[i].id }
    end
  end
  for i = #near, count + 1, -1 do near[i] = nil end
  table.sort(near, closer)
  local text = string.format("%05d %s %3d %.2f", frame, near[1] and kinds[near[1].id % 5 + 1] or "none",
    count, near[1] and near[1].d or 0)
  for word in text:gmatch("%S+") do total = (total * 33 + #word + word:byte(1)) % 1000003 end
end
print("frame", frames, total)
