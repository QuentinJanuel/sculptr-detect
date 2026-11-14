import type { GameContent, ObjectContent } from "@sculptr/sdk";
import { findSaveModel, type Result } from "./saves.ts";

/** How I Wanna engines name a player object. */
const PLAYER_NAME = /^(obj_?|o_?)?(player|kid)_?2?$/iu;

/** How a candidate was found. */
export type PlayerSource = "save" | "name";

export interface PlayerCandidate {
  /** A GML expression naming the object. */
  ref: string;
  /** The object's name, for logging. Sometimes empty. */
  name: string;
  source: PlayerSource;
}

type NonEmptyArray<T> = [T, ...T[]];

export interface PlayerModel {
  /** Strongest source first. */
  candidates: NonEmptyArray<PlayerCandidate>;
}

/** The index of an object a save model named: an id reference like `(7)`, or -- for a game whose
 *  names survived -- the name itself. */
const indexOfRef = function (ref: string, objects: readonly ObjectContent[]): number {
  const asId = /^\((\d+)\)$/u.exec(ref);
  if (asId) {
    const index = Number(asId[1]);
    return index < objects.length ? index : -1;
  }
  return objects.findIndex((object) => object.name === ref);
};

/**
 * Find objects that look like the player, best first.
 */
export const findPlayerObjects = function (game: GameContent): Result<PlayerModel, string> {
  if (game.objects.length === 0) {
    return { ok: false, error: "this game's code could not be read" };
  }

  const candidates: PlayerCandidate[] = [];
  const seen = new Set<number>();
  const add = function (index: number, source: PlayerSource): void {
    if (index < 0 || seen.has(index)) return;
    seen.add(index);
    candidates.push({ ref: `(${index})`, name: game.objects[index]?.name ?? "", source });
  };

  const saves = findSaveModel(game);
  if (saves.ok) {
    for (const ref of saves.value.players) add(indexOfRef(ref, game.objects), "save");
  }
  game.objects.forEach((object, index) => {
    if (object.name && PLAYER_NAME.test(object.name)) add(index, "name");
  });

  if (candidates.length === 0) {
    return { ok: false, error: "nothing in this game saves a position or is named like a player" };
  }
  return { ok: true, value: { candidates: candidates as NonEmptyArray<PlayerCandidate> } };
};
