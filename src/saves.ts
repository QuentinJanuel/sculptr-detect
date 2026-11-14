import type { Block, Expr, GameContent, Stmt } from "@sculptr/sdk";

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export interface SaveModel {
  players: string[];
  /** The lines that store the player's position */
  positionWrites: Stmt[];
  /** Load routines names */
  loads: string[];
  carried: string[];
  createReads: string[];
}

/**
 * Where a value came from:
 * - `room`: the current room
 * - `x:<object>` / `y:<object>`: that object's position
 * - `read:<channel>`: read from storage
 * - `arg:<n>`, `handle:<n>`: the script's own argument n
 */
type Tags = Set<string>;

const FILE_OPEN = new Set([
  "file_bin_open",
  "file_text_open_read",
  "file_text_open_write",
  "file_text_open_append",
]);
const HANDLE_READS = new Set([
  "file_bin_read_byte",
  "file_text_read_real",
  "file_text_read_string",
  "buffer_read",
]);
const HANDLE_WRITES = new Set([
  "file_bin_write_byte",
  "file_text_write_real",
  "file_text_write_string",
  "buffer_write",
]);

const key = (expr: Expr | undefined) => JSON.stringify(expr ?? null);

/** What a helper does with its arguments */
interface Summary {
  writes: { value: number; handle: number | null; channel: string | null }[];
  returns: { handle: number | null; channel: string | null }[];
}

interface Facts {
  script: string;
  vars: Map<string, Tags>;
  aliases: Map<string, string>;
  argAliases: Map<string, number>;
  handles: Map<string, string>;
  writes: { channel: string; tags: Tags; stmt: Stmt | null }[];
  positionReads: { object: string; tags: Tags }[];
  roomGotos: Tags[];
  globalAssigns: { name: string; tags: Tags; topLevel: boolean }[];
  counted: Set<string>;
  calls: Set<string>;
  returns: Tags;
  globalReads: Set<string>;
}

const varKey = function (expr: Expr): string | null {
  if (expr.k === "var" && (expr.scope === "local" || expr.scope === "self"))
    return `${expr.scope}:${expr.name}`;
  return null;
};

const objectOf = function (expr: Expr, facts: Facts): string | null {
  if (expr.k === "asset" && expr.kind === "object") return expr.name;
  if (
    expr.k === "number" &&
    Number.isInteger(expr.value) &&
    expr.value >= 0 &&
    expr.value < 100000
  ) {
    return `(${expr.value})`;
  }
  const variable = varKey(expr);
  return variable ? (facts.aliases.get(variable) ?? null) : null;
};

class Collector {
  readonly facts: Facts;
  readonly summaries: Map<string, Summary>;
  current: Stmt | null = null;

  constructor(script: string, summaries: Map<string, Summary>) {
    this.summaries = summaries;
    this.facts = {
      script,
      vars: new Map(),
      aliases: new Map(),
      argAliases: new Map(),
      handles: new Map(),
      writes: [],
      positionReads: [],
      roomGotos: [],
      globalAssigns: [],
      counted: new Set(),
      calls: new Set(),
      returns: new Set(),
      globalReads: new Set(),
    };
  }

  /** `within` is the object a surrounding `with` runs as. */
  tags(expr: Expr, within: string | null): Tags {
    const out: Tags = new Set();
    const merge = (e: Expr) => this.tags(e, within).forEach((t) => out.add(t));
    switch (expr.k) {
      case "arg":
        if (expr.index !== null) out.add(`arg:${expr.index}`);
        break;
      case "var":
        if (expr.scope === "builtin" && expr.name === "room") out.add("room");
        else if (expr.scope === "builtin" && within && (expr.name === "x" || expr.name === "y")) {
          out.add(`${expr.name}:${within}`);
        } else if (expr.scope === "global") {
          out.add(`read:global:${expr.name}`);
          this.facts.globalReads.add(expr.name);
        } else {
          const variable = varKey(expr);
          this.facts.vars.get(variable ?? "")?.forEach((t) => out.add(t));
        }
        break;
      case "field": {
        const object = objectOf(expr.of, this.facts);
        if (object && (expr.name === "x" || expr.name === "y")) out.add(`${expr.name}:${object}`);
        else merge(expr.of);
        break;
      }
      case "index":
        merge(expr.of);
        break;
      case "op":
        expr.args.forEach(merge);
        break;
      case "call": {
        const channel = this.readChannel(expr);
        if (channel) out.add(channel.startsWith("handle:") ? channel : `read:${channel}`);
        for (const returned of this.summaries.get(expr.name)?.returns ?? []) {
          const resolved =
            returned.handle === null
              ? returned.channel
              : this.handleChannel(expr.args[returned.handle]);
          if (resolved) out.add(resolved.startsWith("handle:") ? resolved : `read:${resolved}`);
        }
        expr.args.forEach(merge);
        break;
      }
      default:
        break;
    }
    return out;
  }

  /** The file it was opened on, or `handle:<n>` inside a helper. */
  handleChannel(handle: Expr | undefined): string | null {
    if (!handle) return null;
    if (handle.k === "arg" && handle.index !== null) return `handle:${handle.index}`;
    const variable = varKey(handle);
    if (variable && this.facts.argAliases.has(variable))
      return `handle:${this.facts.argAliases.get(variable)}`;
    return (variable && this.facts.handles.get(variable)) || "file:?";
  }

  readChannel(call: Extract<Expr, { k: "call" }>): string | null {
    const [first, second, third] = call.args;
    if (HANDLE_READS.has(call.name) && first) return this.handleChannel(first);
    if (call.name.startsWith("ini_read_")) return `ini:${key(first)}/${key(second)}`;
    if (/^registry_read_.*_ext$/u.test(call.name)) return `registry:${key(first)}/${key(second)}`;
    if (call.name.startsWith("registry_read_")) return `registry:${key(first)}`;
    if (call.name === "ds_map_find_value") return `map:${key(second)}`;
    void third;
    return null;
  }

  writeOf(call: Extract<Expr, { k: "call" }>): { channel: string; value: Expr } | null {
    const [first, second, third] = call.args;
    if (HANDLE_WRITES.has(call.name) && first) {
      const value = call.name === "buffer_write" ? third : second;
      return value ? { channel: this.handleChannel(first)!, value } : null;
    }
    if (call.name.startsWith("ini_write_") && third)
      return { channel: `ini:${key(first)}/${key(second)}`, value: third };
    if (/^registry_write_.*_ext$/u.test(call.name) && third) {
      return { channel: `registry:${key(first)}/${key(second)}`, value: third };
    }
    if (call.name.startsWith("registry_write_") && second)
      return { channel: `registry:${key(first)}`, value: second };
    if ((call.name === "ds_map_add" || call.name === "ds_map_replace") && third) {
      return { channel: `map:${key(second)}`, value: third };
    }
    return null;
  }

  block(block: Block, nested: boolean, within: string | null): void {
    for (const stmt of block) this.statement(stmt, nested, within);
  }

  statement(stmt: Stmt, nested: boolean, within: string | null): void {
    this.current = stmt;
    switch (stmt.k) {
      case "assign":
        this.assign(stmt.target, stmt.op, stmt.value, nested, within);
        break;
      case "call":
        this.call(stmt.call, nested, within);
        break;
      case "if":
        this.tags(stmt.cond, within);
        this.expressionCalls(stmt.cond, nested, within);
        this.block(stmt.then, true, within);
        this.block(stmt.else, true, within);
        break;
      case "with": {
        const object = objectOf(stmt.target, this.facts);
        this.block(stmt.body, true, object ?? within);
        break;
      }
      case "loop":
        this.block(stmt.body, true, within);
        break;
      case "switch":
        this.tags(stmt.value, within);
        for (const body of stmt.bodies) {
          this.block(body, true, within);
        }
        break;
      case "exit":
        if (stmt.value) {
          this.expressionCalls(stmt.value, nested, within);
          this.tags(stmt.value, within).forEach((t) => this.facts.returns.add(t));
        }
        break;
      default:
        break;
    }
  }

  /** `x = file_bin_read_byte(f)` counts as a call. */
  expressionCalls(expr: Expr, nested: boolean, within: string | null): void {
    if (expr.k === "call") {
      this.call(expr, nested, within);
    } else if (expr.k === "op") {
      expr.args.forEach((arg) => this.expressionCalls(arg, nested, within));
    } else if (expr.k === "field" || expr.k === "index") {
      this.expressionCalls(expr.of, nested, within);
    }
  }

  call(call: Extract<Expr, { k: "call" }>, nested: boolean, within: string | null): void {
    if (call.kind === "script") this.facts.calls.add(call.name);
    const write = this.writeOf(call);
    if (write)
      this.facts.writes.push({
        channel: write.channel,
        tags: this.tags(write.value, within),
        stmt: this.current,
      });
    for (const summarized of this.summaries.get(call.name)?.writes ?? []) {
      const value = call.args[summarized.value];
      const channel =
        summarized.handle === null
          ? summarized.channel
          : this.handleChannel(call.args[summarized.handle]);
      if (value && channel)
        this.facts.writes.push({ channel, tags: this.tags(value, within), stmt: this.current });
    }
    if (call.name === "room_goto" && call.args[0])
      this.facts.roomGotos.push(this.tags(call.args[0], within));
    if (call.name === "instance_create" && call.args.length >= 3) {
      const object = objectOf(call.args[2]!, this.facts);
      if (object) {
        const tags = this.tags(call.args[0]!, within);
        this.tags(call.args[1]!, within).forEach((t) => tags.add(t));
        this.facts.positionReads.push({ object, tags });
      }
    }
    call.args.forEach((arg) => this.expressionCalls(arg, nested, within));
  }

  assign(target: Expr, op: string, value: Expr, nested: boolean, within: string | null): void {
    this.expressionCalls(value, nested, within);
    const tags = this.tags(value, within);

    // Which file a handle is
    if (value.k === "call" && FILE_OPEN.has(value.name)) {
      const variable = varKey(target);
      if (variable) this.facts.handles.set(variable, `file:${key(value.args[0])}`);
    }

    const variable = varKey(target);
    if (variable) {
      const known = this.facts.vars.get(variable) ?? new Set<string>();
      tags.forEach((t) => known.add(t));
      this.facts.vars.set(variable, known);
      const object = objectOf(value, this.facts);
      if (object && value.k !== "number") this.facts.aliases.set(variable, object);
      if (value.k === "arg" && value.index !== null)
        this.facts.argAliases.set(variable, value.index);
      return;
    }

    if (target.k === "var" && target.scope === "global") {
      if (op === "=") {
        this.facts.globalAssigns.push({ name: target.name, tags, topLevel: !nested });
        // For things like `global.savePlayerX = objPlayer.x`
        this.facts.writes.push({ channel: `global:${target.name}`, tags, stmt: this.current });
      } else if (op === "+=" || op === "-=") {
        this.facts.counted.add(target.name);
      }
      return;
    }
    if (target.k === "index" && target.of.k === "var" && target.of.scope === "global") {
      if (op === "=")
        this.facts.writes.push({ channel: `global:${target.of.name}`, tags, stmt: this.current });
      else if (op === "+=" || op === "-=") this.facts.counted.add(target.of.name);
      return;
    }

    // When we set the player's position
    const positionObject =
      target.k === "field" && (target.name === "x" || target.name === "y")
        ? objectOf(target.of, this.facts)
        : target.k === "var" &&
            target.scope === "builtin" &&
            (target.name === "x" || target.name === "y")
          ? within
          : null;
    if (positionObject) this.facts.positionReads.push({ object: positionObject, tags });
  }
}

const collect = function (script: string, body: Block, summaries: Map<string, Summary>): Facts {
  const first = new Collector(script, summaries);
  first.block(body, false, null);
  const second = new Collector(script, summaries);
  second.facts.vars = first.facts.vars;
  second.facts.aliases = first.facts.aliases;
  second.facts.argAliases = first.facts.argAliases;
  second.facts.handles = first.facts.handles;
  second.block(body, false, null);
  return second.facts;
};

const readChannels = function (tags: Tags): string[] {
  return [...tags].filter((t) => t.startsWith("read:")).map((t) => t.slice("read:".length));
};

const objectsIn = function (tags: Tags, axis: "x" | "y"): string[] {
  return [...tags].filter((t) => t.startsWith(`${axis}:`)).map((t) => t.slice(2));
};

const argOf = function (tags: Tags, prefix: string): number[] {
  return [...tags].filter((t) => t.startsWith(prefix)).map((t) => Number(t.slice(prefix.length)));
};

const summarize = function (facts: Facts): Summary {
  const writes: Summary["writes"] = [];
  for (const write of facts.writes) {
    const handle = write.channel.startsWith("handle:")
      ? Number(write.channel.slice("handle:".length))
      : null;
    if (write.channel.startsWith("global:")) continue;
    for (const value of argOf(write.tags, "arg:")) {
      writes.push({ value, handle, channel: handle === null ? write.channel : null });
    }
  }
  const returns: Summary["returns"] = [
    ...argOf(facts.returns, "handle:").map((handle) => ({ handle, channel: null })),
    ...readChannels(facts.returns)
      .filter((channel) => !channel.startsWith("global:"))
      .map((channel) => ({ handle: null, channel })),
  ];
  return { writes, returns };
};

/** Force it to terminate */
const MAX_SUMMARY_ROUNDS = 50;

const collectAll = function (game: GameContent): Facts[] {
  let summaries = new Map<string, Summary>();
  let facts: Facts[] = [];
  // Fix point
  let previous = "";
  for (let round = 0; round < MAX_SUMMARY_ROUNDS; round += 1) {
    const known = summaries;
    facts = game.scripts.map((script) => collect(script.name, script.body, known));
    summaries = new Map(facts.map((f) => [f.script, summarize(f)]));
    const settled = JSON.stringify([...summaries]);
    if (settled === previous) break;
    previous = settled;
  }
  return facts;
};

const globalsReadBy = function (body: Block, game: GameContent, skip: Set<string>): Set<string> {
  const found = new Set<string>();
  const called = new Set<string>();
  const expr = (e: Expr): void => {
    switch (e.k) {
      case "var":
        if (e.scope === "global") found.add(e.name);
        break;
      case "field":
        expr(e.of);
        break;
      case "index":
        expr(e.of);
        e.at.forEach(expr);
        break;
      case "op":
        e.args.forEach(expr);
        break;
      case "call":
        if (e.kind === "script") called.add(e.name);
        e.args.forEach(expr);
        break;
      default:
        break;
    }
  };
  const block = (b: Block): void => {
    for (const s of b) {
      switch (s.k) {
        case "assign":
          expr(s.target);
          expr(s.value);
          break;
        case "call":
          expr(s.call);
          break;
        case "if":
          expr(s.cond);
          block(s.then);
          block(s.else);
          break;
        case "with":
          expr(s.target);
          block(s.body);
          break;
        case "loop":
          block(s.body);
          break;
        case "switch":
          expr(s.value);
          s.bodies.forEach(block);
          break;
        case "exit":
          if (s.value) expr(s.value);
          break;
        default:
          break;
      }
    }
  };
  block(body);
  for (const name of called) {
    if (skip.has(name)) continue;
    const script = game.scripts.find((candidate) => candidate.name === name);
    if (script) block(script.body);
  }
  return found;
};

export const findSaveModel = function (game: GameContent): Result<SaveModel, string> {
  if (game.scripts.length === 0) {
    return { ok: false, error: "this game's code could not be read" };
  }

  const facts = collectAll(game);

  // Save candidates: room and a player's x and y all end up in storage
  const saveCandidates = facts.flatMap((f) => {
    const written = new Set<string>();
    f.writes.forEach((w) => w.tags.forEach((t) => written.add(t)));
    const xs = objectsIn(written, "x");
    const ys = new Set(objectsIn(written, "y"));
    const players = xs.filter((object) => ys.has(object));
    if (!written.has("room") || players.length === 0) return [];
    const channels = f.writes
      .filter((w) => w.tags.has("room") || [...w.tags].some((t) => /^[xy]:/u.test(t)))
      .map((w) => w.channel);
    return [{ facts: f, players, channels: [...new Set(channels)] }];
  });

  // Load candidates: stored values end up in a player's position, and a stored value picks the room
  const loadCandidates = facts.flatMap((f) => {
    const positions = f.positionReads.filter((p) => readChannels(p.tags).length > 0);
    const gotos = f.roomGotos.filter((tags) => readChannels(tags).length > 0);
    if (positions.length === 0 || gotos.length === 0) return [];
    const channels = new Set<string>();
    positions.forEach((p) => readChannels(p.tags).forEach((c) => channels.add(c)));
    gotos.forEach((tags) => readChannels(tags).forEach((c) => channels.add(c)));
    return [
      { facts: f, players: [...new Set(positions.map((p) => p.object))], channels: [...channels] },
    ];
  });

  // Pairing: a save is believed only if some load reads what it writes and vice versa
  const pairedSaves = saveCandidates.filter((save) =>
    loadCandidates.some((load) => load.channels.some((c) => save.channels.includes(c))),
  );
  const pairedLoads = loadCandidates.filter((load) =>
    pairedSaves.some((save) => save.channels.some((c) => load.channels.includes(c))),
  );

  const loadNames = new Set(pairedLoads.map((load) => load.facts.script));
  const innermost = pairedLoads.filter(
    (load) => ![...load.facts.calls].some((c) => c !== load.facts.script && loadNames.has(c)),
  );

  if (pairedSaves.length === 0 || innermost.length === 0) {
    const reason =
      saveCandidates.length === 0
        ? "no script stores the room and a player's position"
        : loadCandidates.length === 0
          ? "no script puts a stored position back into a player and changes room"
          : "no save routine and load routine use the same storage";
    return { ok: false, error: reason };
  }

  const players = [
    ...new Set([...pairedSaves.flatMap((s) => s.players), ...innermost.flatMap((l) => l.players)]),
  ];
  const playerSet = new Set(players);
  const routineNames = new Set([
    ...pairedSaves.map((s) => s.facts.script),
    ...innermost.map((l) => l.facts.script),
  ]);

  // Incremented outside the save/load
  const counters = new Set<string>();
  facts
    .filter((f) => !routineNames.has(f.script))
    .forEach((f) => f.counted.forEach((c) => counters.add(c)));
  for (const object of game.objects) {
    for (const body of Object.values(object.events)) {
      if (body) collect(object.name, body, new Map()).counted.forEach((c) => counters.add(c));
    }
  }

  const restored = new Set(
    innermost.flatMap((load) =>
      load.facts.globalAssigns
        .filter((a) => a.topLevel && readChannels(a.tags).length > 0 && !counters.has(a.name))
        .map((a) => a.name),
    ),
  );

  const located = pairedSaves
    .flatMap((save) => save.facts.writes)
    .filter((w) => [...w.tags].some((t) => /^[xy]:/u.test(t)) && w.stmt?.at !== undefined);
  const positionWrites = [...new Map(located.map((w) => [w.stmt!.at, w.stmt!])).values()];
  if (positionWrites.length === 0) {
    return {
      ok: false,
      error: "no save routine stores the position at a line that can be addressed",
    };
  }

  const readBySaves = new Set<string>();
  for (const save of pairedSaves) {
    for (const name of save.facts.globalReads) readBySaves.add(name);
  }
  const carried = [...restored].filter((name) => readBySaves.has(name));

  const readAtCreate = new Set<string>();
  for (const object of game.objects) {
    if (playerSet.has(object.name) && object.events.create) {
      globalsReadBy(object.events.create, game, routineNames).forEach((name) =>
        readAtCreate.add(name),
      );
    }
  }

  return {
    ok: true,
    value: {
      players,
      positionWrites,
      loads: innermost.map((load) => load.facts.script),
      carried,
      createReads: carried.filter((name) => readAtCreate.has(name)),
    },
  };
};
