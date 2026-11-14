/**
 * The save model against small games written to look like the real ones.
 *
 * Each fixture is the shape of a real game's code, cut down to what matters: the engines' mappers
 * produce exactly this format, so what passes here is what a real game gets. The real games
 * themselves are not checked in -- their code is not ours to redistribute.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { At, Block, Expr, GameContent, Stmt } from "@sculptr/sdk";
import { findSaveModel } from "./saves.ts";

// -- Building fixtures ------------------------------------------------------------------------------

const num = (value: number): Expr => ({ k: "number", value });
const str = (value: string): Expr => ({ k: "string", value });
const local = (name: string): Expr => ({ k: "var", scope: "local", name });
const global = (name: string): Expr => ({ k: "var", scope: "global", name });
const builtin = (name: string): Expr => ({ k: "var", scope: "builtin", name });
const object = (name: string): Expr => ({ k: "asset", kind: "object", name });
const arg = (index: number): Expr => ({ k: "arg", index });
const field = (of: Expr, name: string): Expr => ({ k: "field", of, name });
const call = (name: string, ...args: Expr[]): Expr => ({ k: "call", kind: "builtin", name, args });
const script = (name: string, ...args: Expr[]): Expr => ({ k: "call", kind: "script", name, args });
const op = (o: string, ...args: Expr[]): Expr => ({ k: "op", op: o, args });

/**
 * Every fixture statement gets a token, because every real one does.
 *
 * A save routine is only usable if the lines that store the position can be pointed at, so a
 * fixture without tokens would be rejected -- correctly, but it would test the rejection rather
 * than the thing. `noAt` below is how the rejection itself is tested.
 */
let nextAt = 0;
const at = () => ({ at: `fixture#${(nextAt += 1)}` as At });

/** The same statement with its token removed: what a line the backend could not place looks like. */
/** The same block with the `at` dropped from whatever an `if` holds. */
const stripped = function (body: Block): Block {
  const out: Block = [];
  for (const stmt of body) {
    out.push(stmt.k === "if" ? { ...stmt, then: stmt.then.map(noAt) } : stmt);
  }
  return out;
};

const noAt = <T extends Stmt>(stmt: T): T => {
  const { at: _dropped, ...rest } = stmt;
  return rest as T;
};

const set = (target: Expr, value: Expr): Stmt => ({ k: "assign", ...at(), target, op: "=", value });
const add = (target: Expr, value: Expr): Stmt => ({
  k: "assign",
  ...at(),
  target,
  op: "+=",
  value,
});
const run = (expr: Expr): Stmt => ({
  k: "call",
  ...at(),
  call: expr as Extract<Expr, { k: "call" }>,
});
const when = (cond: Expr, then: Block, otherwise: Block = []): Stmt => ({
  k: "if",
  ...at(),
  cond,
  then,
  else: otherwise,
});
const ret = (value: Expr | null = null): Stmt => ({ k: "exit", ...at(), value });

const game = function (
  scripts: Record<string, Block>,
  objects: GameContent["objects"] = [],
): GameContent {
  return {
    scripts: Object.entries(scripts).map(([name, body]) => ({ name, body })),
    objects,
    events: [],
    sounds: [],
    rooms: [],
  };
};

/** The Moon's engine: a binary file, `player`/`player2` by gravity, gravity itself in the file. */
const moon = game({
  saveGame: [
    set(
      local("f"),
      call("file_bin_open", op("+", str("save"), call("string", global("savenum"))), num(1)),
    ),
    set(local("tem"), builtin("room")),
    run(call("file_bin_write_byte", local("f"), local("tem"))),
    when(op("==", global("grav"), num(0)), [
      set(local("tem"), field(object("player"), "x")),
      run(call("file_bin_write_byte", local("f"), local("tem"))),
      set(local("tem"), field(object("player"), "y")),
      run(call("file_bin_write_byte", local("f"), local("tem"))),
    ]),
    when(op("==", global("grav"), num(1)), [
      set(local("tem"), field(object("player2"), "x")),
      run(call("file_bin_write_byte", local("f"), local("tem"))),
      set(local("tem"), field(object("player2"), "y")),
      run(call("file_bin_write_byte", local("f"), local("tem"))),
    ]),
    run(call("file_bin_write_byte", local("f"), global("grav"))),
    run(call("file_bin_close", local("f"))),
  ],
  saveExe: [
    set(
      local("f"),
      call("file_bin_open", op("+", str("save"), call("string", global("savenum"))), num(0)),
    ),
    set(local("roomTo"), call("file_bin_read_byte", local("f"))),
    run(call("room_goto", local("roomTo"))),
    set(field(object("player"), "x"), call("file_bin_read_byte", local("f"))),
    set(field(object("player"), "y"), call("file_bin_read_byte", local("f"))),
    set(global("grav"), call("file_bin_read_byte", local("f"))),
    set(global("image_xscale"), num(0)),
  ],
  tempExe: [
    run(script("saveExe")),
    when(op("==", global("grav"), num(1)), [add(field(object("player"), "y"), num(4))]),
  ],
  killPlayer: [add(global("death"), num(1))],
});

test("finds the Moon's save and load, and the player's two gravity objects", () => {
  const model = findSaveModel(moon);
  assert.equal(model.ok, true);
  if (!model.ok) return;
  const value = model.value;
  assert.deepEqual(value.players, ["player", "player2"]);
  assert.ok(value.positionWrites.length > 0);
  // Every line it will attach to is addressable, which is what makes the game usable at all.
  assert.ok(value.positionWrites.every((w) => w.at !== undefined));
  assert.deepEqual(value.loads, ["saveExe"]);
  // Gravity comes back from the save; a counter does not.
  assert.deepEqual(value.carried, ["grav"]);
});

test("treats a script that only wraps the load routine as a wrapper, not a second load", () => {
  const wrapped = game({
    ...Object.fromEntries(moon.scripts.map((s) => [s.name, s.body])),
    loadAndGo: [...moon.scripts.find((s) => s.name === "saveExe")!.body, run(script("saveExe"))],
  });
  const model = findSaveModel(wrapped);
  assert.equal(model.ok, true);
  if (!model.ok) return;
  const value = model.value;
  assert.deepEqual(value.loads, ["saveExe"]);
});

/** A YoYoYo-style engine: globals are the save, a death rewrites the file, and argument0 says which. */
const yoyo = game({
  scrSaveGame: [
    set(local("savePosition"), arg(0)),
    when(local("savePosition"), [
      set(global("saveRoom"), call("room_get_name", builtin("room"))),
      set(global("savePlayerX"), field(object("objPlayer"), "x")),
      set(global("savePlayerY"), field(object("objPlayer"), "y")),
      set(global("saveGrav"), global("grav")),
    ]),
    run(call("ds_map_add", local("map"), str("death"), global("death"))),
  ],
  scrLoadGame: [
    set(global("grav"), global("saveGrav")),
    run(call("instance_create", global("savePlayerX"), global("savePlayerY"), object("objPlayer"))),
    run(call("room_goto", call("asset_get_index", global("saveRoom")))),
  ],
  scrKillPlayer: [add(global("death"), num(1)), run(script("scrSaveGame", num(0)))],
  scrCamera: [
    set(global("camX"), field(object("objPlayer"), "x")),
    set(global("camY"), field(object("objPlayer"), "y")),
    set(global("camRoom"), builtin("room")),
  ],
});

test("pairs a globals-based save with its load, whatever the `if` around the position says", () => {
  const model = findSaveModel(yoyo);
  assert.equal(model.ok, true);
  if (!model.ok) return;
  const value = model.value;
  assert.deepEqual(value.players, ["objPlayer"]);
  // The guard this used to classify -- `if (argument0)`, so a death's `scrSaveGame(0)` does not
  // count -- is not classified any more. The insertion sits on the line inside the `if`, so a call
  // that does not reach it never runs the mod's GML, whatever the condition was.
  assert.ok(value.positionWrites.length > 0);
  assert.deepEqual(value.loads, ["scrLoadGame"]);
  assert.deepEqual(value.carried, ["grav"]);
});

// The trade this design makes: a game whose save line cannot be addressed is now unsupported
// rather than supported by a guess about the `if`s around it. Saying so is the point -- a silent
// wrong guess is a quicksave that survives a real save, which is the bug that eats a run.
test("refuses a save routine whose position write cannot be pointed at", () => {
  const unplaceable = game({
    ...Object.fromEntries(yoyo.scripts.map((s) => [s.name, s.body])),
    scrSaveGame: stripped(yoyo.scripts.find((s) => s.name === "scrSaveGame")!.body),
  });
  const model = findSaveModel(unplaceable);
  assert.equal(model.ok, false);
  if (model.ok) return;
  assert.match(model.error, /line that can be addressed/u);
});

test("ignores a script that stores the player's position somewhere nothing loads from", () => {
  const model = findSaveModel(yoyo);
  assert.equal(model.ok, true);
  if (!model.ok) return;
  const value = model.value;
  // scrCamera writes camX/camY/camRoom, which no load reads: only scrSaveGame's two lines count.
  assert.equal(value.positionWrites.length, 2);
});

/** Storage behind helpers, and the registry: `writeValue(key, v)` and `readValue(key)`. */
const helpers = game({
  writeBytes: [set(local("file"), arg(0)), run(call("file_bin_write_byte", local("file"), arg(1)))],
  readBytes: [set(local("file"), arg(0)), ret(call("file_bin_read_byte", local("file")))],
  saveGame: [
    when(call("instance_exists", object("oPlayer")), [
      set(local("f"), call("file_bin_open", str("save"), num(1))),
      run(script("writeBytes", local("f"), field(object("oPlayer"), "x"))),
      run(script("writeBytes", local("f"), field(object("oPlayer"), "y"))),
      run(script("writeBytes", local("f"), builtin("room"))),
    ]),
  ],
  loadGame: [
    set(local("f"), call("file_bin_open", str("save"), num(0))),
    set(local("px"), script("readBytes", local("f"))),
    set(local("py"), script("readBytes", local("f"))),
    run(call("instance_create", local("px"), local("py"), object("oPlayer"))),
    run(call("room_goto", script("readBytes", local("f")))),
  ],
});

test("sees storage done through helper scripts", () => {
  const model = findSaveModel(helpers);
  assert.equal(model.ok, true);
  if (!model.ok) return;
  const value = model.value;
  assert.ok(value.positionWrites.length > 0);
  assert.deepEqual(value.loads, ["loadGame"]);
});

/**
 * The same, behind four hops of helper: `saveGame` -> w1 -> w2 -> w3 -> the builtin. Each round of
 * summarising resolves one hop, so this is deeper than any fixed number of rounds would reach.
 */
const deepHelpers = game({
  w3: [set(local("file"), arg(0)), run(call("file_bin_write_byte", local("file"), arg(1)))],
  w2: [run(script("w3", arg(0), arg(1)))],
  w1: [run(script("w2", arg(0), arg(1)))],
  r3: [set(local("file"), arg(0)), ret(call("file_bin_read_byte", local("file")))],
  r2: [ret(script("r3", arg(0)))],
  r1: [ret(script("r2", arg(0)))],
  saveGame: [
    set(local("f"), call("file_bin_open", str("save"), num(1))),
    run(script("w1", local("f"), field(object("oPlayer"), "x"))),
    run(script("w1", local("f"), field(object("oPlayer"), "y"))),
    run(script("w1", local("f"), builtin("room"))),
  ],
  loadGame: [
    set(local("f"), call("file_bin_open", str("save"), num(0))),
    set(local("px"), script("r1", local("f"))),
    set(local("py"), script("r1", local("f"))),
    run(call("instance_create", local("px"), local("py"), object("oPlayer"))),
    run(call("room_goto", script("r1", local("f")))),
  ],
});

test("follows storage through a helper chain of any depth", () => {
  const model = findSaveModel(deepHelpers);
  assert.equal(model.ok, true);
  if (!model.ok) return;
  const value = model.value;
  assert.deepEqual(value.players, ["oPlayer"]);
  assert.deepEqual(value.loads, ["loadGame"]);
  assert.equal(value.positionWrites.length, 2);
});

test("follows a player object held in a variable, and numbered objects", () => {
  const aliased = game({
    saveGame: [
      set(local("obj"), object("player2")),
      run(call("registry_write_real", str("room"), builtin("room"))),
      run(call("registry_write_real", str("x"), field(local("obj"), "x"))),
      run(call("registry_write_real", str("y"), field(num(428), "y"))),
      run(call("registry_write_real", str("y"), field(local("obj"), "y"))),
    ],
    loadGame: [
      run(call("room_goto", call("registry_read_real", str("room")))),
      set(field(num(428), "x"), call("registry_read_real", str("x"))),
    ],
  });
  const model = findSaveModel(aliased);
  assert.equal(model.ok, true);
  if (!model.ok) return;
  const value = model.value;
  assert.deepEqual(value.players, ["player2", "(428)"]);
});

test("says why when nothing in the game looks like a save", () => {
  const model = findSaveModel(game({ hello: [run(call("show_message", str("hi")))] }));
  assert.deepEqual(
    model.ok ? null : model.error,
    "no script stores the room and a player's position",
  );
  assert.equal(findSaveModel(game({})).ok, false);
});
