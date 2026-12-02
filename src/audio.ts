import type { Block, Expr, GameContent, Stmt } from "@sculptr/sdk";

export interface AudioModel {
  /** `none`: no volume setting found. `master`: one for everything. `split`: music and sounds apart. */
  kind: "none" | "master" | "split";
  /** A GML expression for the music volume, 0..1. */
  bgm: string;
  /** A GML expression for the sound effects volume, 0..1. */
  sfx: string;
}

/** Calls that set a volume, and which argument is it. `unit`: that argument is 0..1. */
const AUDIO_CALLS: Record<string, { arg: number; unit: boolean }> = {
  audio_master_gain: { arg: 0, unit: true },
  // GMS 1.4's name for it, which takes the listener first
  audio_set_master_gain: { arg: 1, unit: true },
  audio_sound_gain: { arg: 1, unit: true },
  audio_emitter_gain: { arg: 1, unit: true },
  audio_group_set_gain: { arg: 1, unit: true },
  sound_global_volume: { arg: 0, unit: true },
  sound_volume: { arg: 1, unit: true },
  sound_kind_volume: { arg: 1, unit: true },
  FMODMasterSetVolume: { arg: 0, unit: true },
  FMODGroupSetVolume: { arg: 1, unit: true },
  FMODInstanceSetVolume: { arg: 1, unit: true },
  // SuperSound: 0..10000
  SS_SetSoundVol: { arg: 1, unit: false },
};
const BOUNDS = new Set(["clamp", "median", "min", "max"]);
const COMPARE = new Set(["<", "<=", ">", ">="]);

/** Something that holds a volume: a global, or a getter script called with constant keys. */
interface Source {
  gml: string;
  /** What names it, for `volumeLevel` vs `musvol` vs `volcano`. */
  name: string;
  /** How a top-level statement that initialises it looks, for the safety rule. */
  inits: (stmt: Stmt) => boolean;
}

const sourceOf = function (expr: Expr): Source | null {
  if (expr.k === "var" && expr.scope === "global") {
    const { name } = expr;
    return {
      gml: `global.${name}`,
      name,
      inits: (s) =>
        s.k === "assign" &&
        s.op === "=" &&
        s.target.k === "var" &&
        s.target.scope === "global" &&
        s.target.name === name,
    };
  }
  // Renex: `settings("musvol")`, set with `settings("musvol", 0.5)`
  if (
    expr.k === "call" &&
    expr.kind === "script" &&
    expr.args.length > 0 &&
    expr.args.every((a) => a.k === "string" && /^\w+$/u.test(a.value))
  ) {
    const keys = expr.args.map((a) => (a.k === "string" ? a.value : ""));
    return {
      gml: `${expr.name}(${keys.map((k) => `"${k}"`).join(", ")})`,
      name: keys.join("_"),
      inits: (s) =>
        s.k === "call" &&
        s.call.name === expr.name &&
        s.call.args.length === keys.length + 1 &&
        keys.every((k, i) => {
          const arg = s.call.args[i];
          return arg?.k === "string" && arg.value === k;
        }),
    };
  }
  return null;
};

/** `volumeLevel`, `musvol`, `audio_sound_volume`; not `volcano`. */
const VOLUME_WORD = /^(?:mus|music|bgm|sfx|snd|sound|se|master)?vol(?:ume)?$/u;
const words = (name: string) =>
  name.split(/_|\d+|(?<=[a-z])(?=[A-Z])/u).map((word) => word.toLowerCase());
const isVolumeName = (name: string) => words(name).some((word) => VOLUME_WORD.test(word));
const roleOf = function (name: string): "bgm" | "sfx" | "master" {
  if (words(name).some((word) => /^(?:mus|music|bgm|song)/u.test(word))) return "bgm";
  if (words(name).some((word) => /^(?:sfx|snd|sound|se|effects?)(?:vol|volume)?$/u.test(word)))
    return "sfx";
  return "master";
};

function* expressions(stmt: Stmt): Generator<Expr> {
  switch (stmt.k) {
    case "assign":
      yield stmt.target;
      yield stmt.value;
      break;
    case "call":
      yield stmt.call;
      break;
    case "if":
      yield stmt.cond;
      break;
    case "with":
      yield stmt.target;
      break;
    case "switch":
      yield stmt.value;
      break;
    case "exit":
      if (stmt.value) yield stmt.value;
      break;
    default:
      break;
  }
}

function* statements(block: Block): Generator<Stmt> {
  for (const stmt of block) {
    yield stmt;
    if (stmt.k === "if") {
      yield* statements(stmt.then);
      yield* statements(stmt.else);
    } else if (stmt.k === "with" || stmt.k === "loop") {
      yield* statements(stmt.body);
    } else if (stmt.k === "switch") {
      for (const body of stmt.bodies) yield* statements(body);
    }
  }
}

function* subExpressions(expr: Expr): Generator<Expr> {
  yield expr;
  if (expr.k === "call" || expr.k === "op") for (const arg of expr.args) yield* subExpressions(arg);
  else if (expr.k === "field") yield* subExpressions(expr.of);
  else if (expr.k === "index") {
    yield* subExpressions(expr.of);
    for (const at of expr.at) yield* subExpressions(at);
  }
}

const numbersIn = (exprs: readonly Expr[]) =>
  exprs.flatMap((e) => (e.k === "number" ? [e.value] : []));

interface Evidence {
  source: Source;
  /** What the audio call divides it by: 1 when it is passed as is to a 0..1 call. */
  divisors: Set<number>;
  /** Literals it is compared or clamped against. */
  bounds: Set<number>;
  initialised: boolean;
}

/** 1 or 100, or null when the code does not say. */
const scaleOf = function ({ divisors, bounds }: Evidence): number | null {
  if (divisors.size > 1) return null;
  // Divisors win: Seph's 0..1 `musicVolume` starts at 100 until its slider moves.
  if (divisors.size === 1) return [...divisors][0]!;
  if (bounds.has(100)) return 100;
  if (bounds.has(1)) return 1;
  return null;
};

const clamped = (gml: string, scale: number) =>
  `min(1, max(0, ${scale === 1 ? gml : `${gml} / ${scale}`}))`;

/**
 * Find the game's own volume settings, as GML expressions a mod's code can evaluate. Never fails:
 * whatever cannot be found for certain is `1`.
 */
export const findAudioModel = function (game: GameContent): AudioModel {
  const bodies = [...game.scripts, ...game.events, ...game.rooms].map((code) => code.body);
  const found = new Map<string, Evidence>();
  const evidence = function (expr: Expr): Evidence | null {
    const source = sourceOf(expr);
    if (!source || !isVolumeName(source.name)) return null;
    let known = found.get(source.gml);
    if (!known) {
      known = { source, divisors: new Set(), bounds: new Set(), initialised: false };
      found.set(source.gml, known);
    }
    return known;
  };

  const stmts = bodies.flatMap((body) => Array.from(statements(body)));
  const exprs = stmts.flatMap((stmt) =>
    Array.from(expressions(stmt)).flatMap((top) => Array.from(subExpressions(top))),
  );

  // Only what reaches an audio call counts.
  const reached = new Set<Evidence>();
  for (const expr of exprs) {
    const audio = expr.k === "call" ? AUDIO_CALLS[expr.name] : undefined;
    const arg = audio && expr.k === "call" ? expr.args[audio.arg] : undefined;
    if (!audio || !arg) continue;
    for (const sub of subExpressions(arg)) {
      const known = evidence(sub);
      if (known) reached.add(known);
    }
    const direct = evidence(arg);
    if (direct && audio.unit) direct.divisors.add(1);
    const [over, under] = arg.k === "op" && arg.op === "/" ? arg.args : [];
    const divided = over && evidence(over);
    if (divided && under?.k === "number" && under.value > 0 && audio.unit)
      divided.divisors.add(under.value);
  }

  // Scale and initialisation, for those only.
  const tracked = function (expr: Expr): Evidence | null {
    const known = found.get(sourceOf(expr)?.gml ?? "");
    return known && reached.has(known) ? known : null;
  };
  for (const stmt of bodies.flat()) {
    for (const known of reached) if (known.source.inits(stmt)) known.initialised = true;
  }
  for (const stmt of stmts) {
    const known = stmt.k === "assign" ? tracked(stmt.target) : null;
    if (known && stmt.k === "assign" && stmt.value.k === "call" && BOUNDS.has(stmt.value.name)) {
      numbersIn(stmt.value.args).forEach((n) => known.bounds.add(n));
    }
  }
  for (const expr of exprs) {
    const compared = expr.k === "op" && COMPARE.has(expr.op);
    if (!compared && !(expr.k === "call" && BOUNDS.has(expr.name))) continue;
    const args = (expr as Extract<Expr, { args: Expr[] }>).args;
    const known = args.map((arg) => tracked(arg)).find((k) => k !== null);
    if (known) numbersIn(args).forEach((n) => known.bounds.add(n));
  }

  const roles = { bgm: [] as string[], sfx: [] as string[], master: [] as string[] };
  for (const known of reached) {
    const scale = scaleOf(known);
    if (scale === null || !known.initialised) continue;
    roles[roleOf(known.source.name)].push(clamped(known.source.gml, scale));
  }
  // Two candidates for one role is a guess; a wrong volume is worse than none.
  const [master, bgm, sfx] = [roles.master, roles.bgm, roles.sfx].map((list) =>
    list.length === 1 ? list[0]! : null,
  );
  const times = (own: string | null | undefined) =>
    own && master ? `${master} * ${own}` : (own ?? master ?? "1");
  if (bgm || sfx) return { kind: "split", bgm: times(bgm), sfx: times(sfx) };
  if (master) return { kind: "master", bgm: master, sfx: master };
  return { kind: "none", bgm: "1", sfx: "1" };
};
