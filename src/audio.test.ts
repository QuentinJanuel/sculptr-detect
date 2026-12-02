/**
 * Volume detection against small games written to look like the real engines' settings code.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Block, Expr, GameContent, Stmt } from "@sculptr/sdk";
import { findAudioModel } from "./audio.ts";

const global = (name: string): Expr => ({ k: "var", scope: "global", name });
const self = (name: string): Expr => ({ k: "var", scope: "self", name });
const num = (value: number): Expr => ({ k: "number", value });
const str = (value: string): Expr => ({ k: "string", value });
const call = (name: string, ...args: Expr[]): Expr => ({ k: "call", kind: "builtin", name, args });
const script = (name: string, ...args: Expr[]): Expr => ({ k: "call", kind: "script", name, args });
const op = (o: string, ...args: Expr[]): Expr => ({ k: "op", op: o, args }) as Expr;
const set = (target: Expr, value: Expr): Stmt => ({ k: "assign", target, op: "=", value });
const run = (expr: Expr): Stmt => ({ k: "call", call: expr as Extract<Expr, { k: "call" }> });
const when = (cond: Expr, ...then: Block): Stmt => ({ k: "if", cond, then, else: [] });

const game = (...bodies: Block[]): GameContent => ({
  scripts: bodies.map((body, i) => ({ name: `scr${i}`, body })),
  objects: [],
  events: [],
  sounds: [],
  rooms: [],
});

const unit = (gml: string) => `min(1, max(0, ${gml}))`;
const percent = (gml: string) => `min(1, max(0, ${gml} / 100))`;

test("a game with no volume setting plays at 1", () => {
  // yuuutu: the music volume is hard-coded
  const found = findAudioModel(game([run(call("sound_volume", num(3), num(0.8)))]));
  assert.deepEqual(found, { kind: "none", bgm: "1", sfx: "1" });
});

test("one master volume, 0..100, is both", () => {
  // YoYoYo Studio
  const found = findAudioModel(
    game([
      set(
        global("volumeLevel"),
        call("clamp", call("ini_read_real", str("S"), str("V"), num(100)), num(0), num(100)),
      ),
      run(call("audio_master_gain", op("/", global("volumeLevel"), num(100)))),
    ]),
  );
  const expr = percent("global.volumeLevel");
  assert.deepEqual(found, { kind: "master", bgm: expr, sfx: expr });
});

test("music and sounds apart, 0..100 from the bounds the game checks", () => {
  // Nikaple GM8: SuperSound's scale says nothing, the slider's limits do
  const found = findAudioModel(
    game(
      [set(global("audio_music_volume"), num(85)), set(global("audio_sound_volume"), num(100))],
      [
        when(op("<", global("audio_music_volume"), num(100))),
        when(op("<", global("audio_sound_volume"), num(100))),
        run(
          call(
            "SS_SetSoundVol",
            num(0),
            op("+", num(2000), op("*", num(80), global("audio_music_volume"))),
          ),
        ),
        run(call("sound_volume", num(1), op("*", num(0.007), global("audio_sound_volume")))),
      ],
    ),
  );
  assert.deepEqual(found, {
    kind: "split",
    bgm: percent("global.audio_music_volume"),
    sfx: percent("global.audio_sound_volume"),
  });
});

test("only music has a setting: 0..1 passed as is, despite a default of 100", () => {
  // Seph
  const found = findAudioModel(
    game([
      set(global("musicVolume"), num(100)),
      run(call("FMODGroupSetVolume", num(1), global("musicVolume"))),
    ]),
  );
  assert.deepEqual(found, { kind: "split", bgm: unit("global.musicVolume"), sfx: "1" });
});

test("a setting read through a getter script", () => {
  // Renex: settings("musvol"), a 0..1 ds_map entry
  const found = findAudioModel(
    game(
      [
        run(script("settings", str("musvol"), num(0.5))),
        run(script("settings", str("sfxvol"), num(0.5))),
      ],
      [
        run(call("sound_kind_volume", num(1), script("settings", str("musvol")))),
        run(call("sound_kind_volume", num(0), script("settings", str("sfxvol")))),
      ],
    ),
  );
  assert.deepEqual(found, {
    kind: "split",
    bgm: unit('settings("musvol")'),
    sfx: unit('settings("sfxvol")'),
  });
});

test("a master volume scales the split ones", () => {
  // tijit engine 2
  const names = ["volumeMaster", "volumeMusic", "volumeSound"];
  const found = findAudioModel(
    game(
      names.map((name) => set(global(name), num(100))),
      names.map((name) =>
        run(call("audio_sound_gain", num(0), op("/", global(name), num(100)), num(0))),
      ),
    ),
  );
  const master = percent("global.volumeMaster");
  assert.deepEqual(found, {
    kind: "split",
    bgm: `${master} * ${percent("global.volumeMusic")}`,
    sfx: `${master} * ${percent("global.volumeSound")}`,
  });
});

test("names that only contain 'vol' are not volumes", () => {
  const found = findAudioModel(
    game([
      set(global("volcano"), num(1)),
      run(call("audio_master_gain", global("volcano"))),
      set(global("vol_x"), num(100)),
      set(self("x"), global("vol_x")),
    ]),
  );
  assert.equal(found.kind, "none");
});

test("a volume the game never sets unconditionally is not trusted", () => {
  // Reading an unset global is fatal in GameMaker 8 and Studio 1.4 alike.
  const found = findAudioModel(
    game([
      when(global("loaded"), set(global("volume"), num(1))),
      run(call("audio_master_gain", global("volume"))),
    ]),
  );
  assert.equal(found.kind, "none");
});

test("a scale the code does not show is not guessed", () => {
  const found = findAudioModel(
    game([set(global("volume"), num(50)), run(call("SS_SetSoundVol", num(0), global("volume")))]),
  );
  assert.equal(found.kind, "none");
});

test("two candidates for one role are a guess, so neither", () => {
  const found = findAudioModel(
    game([
      set(global("musicVol"), num(1)),
      set(global("bgmVolume"), num(1)),
      run(call("audio_sound_gain", num(0), global("musicVol"), num(0))),
      run(call("audio_sound_gain", num(1), global("bgmVolume"), num(0))),
    ]),
  );
  assert.equal(found.kind, "none");
});

test("a short sound effects name is not taken for a master volume", () => {
  const found = findAudioModel(
    game([
      set(global("bgm_volume"), num(1)),
      set(global("se_volume"), num(1)),
      run(call("audio_sound_gain", num(0), global("bgm_volume"), num(0))),
      run(call("audio_sound_gain", num(1), global("se_volume"), num(0))),
    ]),
  );
  assert.deepEqual(found, {
    kind: "split",
    bgm: unit("global.bgm_volume"),
    sfx: unit("global.se_volume"),
  });
});

test("GMS 1.4's audio_set_master_gain takes the listener first", () => {
  // I wanna follow it: a 0..1 `masterVolume`, set at start and applied to listener 0
  const found = findAudioModel(
    game(
      [set(global("masterVolume"), num(1))],
      [run(call("audio_set_master_gain", num(0), global("masterVolume")))],
    ),
  );
  assert.deepEqual(found, {
    kind: "master",
    bgm: unit("global.masterVolume"),
    sfx: unit("global.masterVolume"),
  });
});
