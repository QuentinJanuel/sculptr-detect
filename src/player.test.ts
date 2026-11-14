/**
 * Player detection against small games written to look like the real ones.
 *
 * The save fixture is the shape `findSaveModel` follows -- a save that puts the room and one
 * object's position into globals, and a load that reads them back -- because that is the source
 * this leans on hardest. Its objects are deliberately *nameless* (`o1`, not `player`), so a test of
 * the save source cannot be passed by the name rule instead. The real games are not checked in;
 * their code is not ours to redistribute.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { At, Block, Expr, GameContent, Stmt } from "@sculptr/sdk";
import { findPlayerObjects } from "./player.ts";

let nextAt = 0;
const at = () => ({ at: `fixture#${(nextAt += 1)}` as At });
const global = (name: string): Expr => ({ k: "var", scope: "global", name });
const builtin = (name: string): Expr => ({ k: "var", scope: "builtin", name });
const asset = (name: string): Expr => ({ k: "asset", kind: "object", name });
const field = (of: Expr, name: string): Expr => ({ k: "field", of, name });
const call = (name: string, ...args: Expr[]): Expr => ({ k: "call", kind: "builtin", name, args });
const set = (target: Expr, value: Expr): Stmt => ({ k: "assign", ...at(), target, op: "=", value });
const run = (expr: Expr): Stmt => ({
  k: "call",
  ...at(),
  call: expr as Extract<Expr, { k: "call" }>,
});

const named = (...names: string[]): GameContent["objects"] =>
  names.map((name) => ({ name, events: {} }));

/** A game that saves and loads one object's position, plus whatever objects it declares. */
const saving = function (player: Expr, objects: GameContent["objects"]): GameContent {
  const save: Block = [
    set(global("saveRoom"), call("room_get_name", builtin("room"))),
    set(global("saveX"), field(player, "x")),
    set(global("saveY"), field(player, "y")),
  ];
  const load: Block = [
    run(call("instance_create", global("saveX"), global("saveY"), player)),
    run(call("room_goto", call("asset_get_index", global("saveRoom")))),
  ];
  return {
    scripts: [
      { name: "scrSave", body: save },
      { name: "scrLoad", body: load },
    ],
    objects,
    events: [],
    sounds: [],
    rooms: [],
  };
};

test("the object whose position the game saves is the player", () => {
  const found = findPlayerObjects(saving(asset("o1"), named("o0", "o1", "o2")));
  assert.ok(found.ok);
  assert.deepEqual(found.value.candidates[0], { ref: "(1)", name: "o1", source: "save" });
});

test("a candidate is an id reference, not a name", () => {
  // Kamilia 3 has an object *called* `move_outside_solid`; GML would read that as the builtin
  // function, so handing a mod the name would hand it something it cannot safely use.
  const found = findPlayerObjects(
    saving(asset("move_outside_solid"), named("o0", "move_outside_solid")),
  );
  assert.ok(found.ok);
  assert.equal(found.value.candidates[0]?.ref, "(1)");
  assert.equal(found.value.candidates[0]?.name, "move_outside_solid");
});

test("a player-shaped name is found when the saves could not be followed", () => {
  const found = findPlayerObjects({
    scripts: [],
    events: [],
    sounds: [],
    rooms: [],
    objects: named("o0", "objPlayer", "spike"),
  });
  assert.ok(found.ok);
  assert.deepEqual(found.value.candidates, [{ ref: "(1)", name: "objPlayer", source: "name" }]);
});

test("the saved object comes before a merely well-named one", () => {
  // The order is the point: a caller that wants certainty reads only as far as it trusts.
  const found = findPlayerObjects(saving(asset("nameless"), named("o0", "nameless", "obj_kid")));
  assert.ok(found.ok);
  assert.deepEqual(
    found.value.candidates.map((c) => [c.name, c.source]),
    [
      ["nameless", "save"],
      ["obj_kid", "name"],
    ],
  );
});

test("an object found by both sources is offered once, by the stronger", () => {
  const found = findPlayerObjects(saving(asset("player"), named("o0", "player")));
  assert.ok(found.ok);
  assert.equal(found.value.candidates.length, 1);
  assert.equal(found.value.candidates[0]?.source, "save");
});

test("an object the save names but the game does not declare is dropped", () => {
  // `indexOfRef` cannot place it, and a candidate a mod cannot address is worse than none.
  const found = findPlayerObjects(saving(asset("ghost"), named("o0", "o1")));
  assert.ok(!found.ok);
});

test("a game with neither source is an error, not an empty answer", () => {
  const found = findPlayerObjects({
    scripts: [],
    events: [],
    sounds: [],
    rooms: [],
    objects: named("o0", "spike"),
  });
  assert.ok(!found.ok);
  assert.match(found.error, /saves a position or is named/u);
});

test("a game whose code could not be read says so", () => {
  const found = findPlayerObjects({ scripts: [], events: [], sounds: [], rooms: [], objects: [] });
  assert.ok(!found.ok);
  assert.match(found.error, /could not be read/u);
});
