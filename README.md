# @sculptr/detect

Detect I Wanna concepts, such as saves, loads, players and volume settings, in a game's code, for [sculptr](https://www.npmjs.com/package/@sculptr/sdk) mods.

```sh
npm install @sculptr/sdk @sculptr/detect
```

```ts
import { createMod } from "@sculptr/sdk";
import { findSaveModel } from "@sculptr/detect";

export default createMod({ id: "you.saves", name: "Saves", version: "1.0.0" }, (mod) => {
  const model = findSaveModel(mod.content);
  if (!model.ok) {
    console.warn(`this game is not supported: ${model.error}`);
    return;
  }

  // Run something right after the game stores the player's position.
  for (const write of model.value.positionWrites) {
    mod.resource.script.insert({
      at: write,
      place: "after",
      body: ({ send }) => send("saved", "string(room)"),
    });
  }
});
```

## Volume

`findAudioModel(mod.content)` finds the game's own volume settings, so a mod's sounds can follow them. It never fails.

```ts
const audio = findAudioModel(mod.content);
// audio.kind: "none" | "master" | "split"
// audio.bgm, audio.sfx: GML expressions, each 0..1
mod.resource.script.create({ name: "sfxVolume", body: () => `return ${audio.sfx};` });
```

- `none`: no setting found; both are `1`.
- `master`: one setting; both are the same expression.
- `split`: music and sounds apart, each times the master if there is one. A missing one is `1`.

The expression is clamped to 0..1 in GML, whatever the game's scale (0..1 or 0..100); a scale the
code does not show is not guessed. Only settings that reach an audio call count: a global such as
`global.volumeLevel`, or a getter script called with constant keys such as Renex's
`settings("musvol")`. Instance variables (`World.bgm_volume`), mute flags and toggles are not.
Nikaple's GameMaker 8 curve is not linear; `value / 100` is close enough.

**When to evaluate it.** The expression has no guard: GameMaker 8 has no conditional expression,
and `variable_global_exists` kills a GameMaker Studio 1.4 game. Reading an unset global is fatal on
both, so a setting is only trusted when the game sets it unconditionally (outside any `if`, loop or
`with`). Evaluate it while the game is playing, such as when the mod plays a sound, not in the mod's
own game start code, which may run before the game loads its settings.

On GameMaker Studio only scripts are readable, so a setting handled only in object events, or in
GameMaker 2.3 functions, is not found and falls back to `1`.
