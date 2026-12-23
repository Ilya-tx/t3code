// oxlint-disable effecttsgo/node-builtin-import -- guard path matching normalizes POSIX and platform paths with node:path.
import * as NodePath from "node:path";

import type { GuardFile, GuardMatch, GuardRule, GuardSeat } from "@t3tools/contracts/guard";
import {
  guardCommandWrites,
  guardCommandSegments,
  type GuardCall,
  type GuardDecision,
} from "@t3tools/provider-core/server/guard";

type Field = keyof GuardMatch;
type Patterns = Partial<Record<Field, RegExp>>;

interface CompiledRule extends Pick<GuardRule, "id" | "verdict" | "reason" | "seats"> {
  readonly match: Patterns;
  readonly unless: Patterns | undefined;
}

interface CompiledSeat extends GuardSeat {
  readonly name: string;
  readonly allowedCommands: ReadonlyArray<RegExp> | undefined;
  readonly allowedWrites: ReadonlyArray<RegExp>;
}

export interface CompiledGuard {
  readonly file: GuardFile;
  readonly seats: ReadonlyArray<CompiledSeat>;
  readonly rules: ReadonlyArray<CompiledRule>;
}

const pattern = (where: string, source: string): RegExp => {
  try {
    return new RegExp(source, "iu");
  } catch {
    // The `u` flag rejects harmless escapes such as `\-`.
    try {
      return new RegExp(source, "i");
    } catch {
      throw new Error(`${where} is not a regular expression: ${source}`);
    }
  }
};

const patterns = (where: string, match: GuardMatch): Patterns =>
  Object.fromEntries(
    Object.entries(match).map(([field, source]) => [field, pattern(`${where}.${field}`, source)]),
  );

/** Throws a plain message for a pattern that does not compile or a seat that does not exist. */
export function compileGuard(file: GuardFile): CompiledGuard {
  const seats = Object.entries(file.seats ?? {}).map(([name, seat]): CompiledSeat => ({
    ...seat,
    name,
    allowedCommands: seat.commands?.allow?.map((source) =>
      pattern(`seats.${name}.commands.allow`, source),
    ),
    allowedWrites: (seat.writeAllow ?? []).map((source) =>
      pattern(`seats.${name}.writeAllow`, source),
    ),
  }));
  const known = new Set(seats.map((seat) => seat.name));
  const requireSeat = (where: string, name: string) => {
    if (!known.has(name)) throw new Error(`${where} names a seat that does not exist: ${name}`);
  };
  for (const name of Object.keys(file.instructions?.seats ?? {})) {
    requireSeat("instructions.seats", name);
  }
  return {
    file,
    seats,
    rules: (file.rules ?? []).map((rule): CompiledRule => {
      for (const name of rule.seats ?? []) requireSeat(`rule ${rule.id}`, name);
      return {
        id: rule.id,
        verdict: rule.verdict,
        reason: rule.reason,
        ...(rule.seats === undefined ? {} : { seats: rule.seats }),
        match: patterns(`rule ${rule.id} match`, rule.match),
        unless: rule.unless && patterns(`rule ${rule.id} unless`, rule.unless),
      };
    }),
  };
}

export const guardSeatForTags = (
  guard: CompiledGuard,
  tags: ReadonlyArray<string>,
): string | undefined =>
  guard.seats.find((seat) => tags.some((tag) => tag.startsWith(seat.tagPrefix)))?.name;

/** One thing a field tests, as the forms it can be written in. */
interface Candidate {
  readonly forms: ReadonlyArray<string>;
  /** For a file, where it really is, which is all `unless` goes by; a name can be a link. */
  readonly places?: ReadonlyArray<string>;
}
type Candidates = ReadonlyArray<Candidate>;

const candidate = (...forms: ReadonlyArray<string>): Candidate => ({ forms });

/** What the paths of a call are tested with. */
interface Places {
  readonly home: string;
  /** Where each path a call names may really be, by the path as written; empty when unknown. */
  readonly realPaths: ReadonlyMap<string, ReadonlyArray<string>>;
}

/** The path with `~` and `..` resolved; undefined for a relative path whose start is unknown. */
const absolutePath = (path: string, cwd: string | undefined, home: string) => {
  const expanded =
    path === "~" || path.startsWith("~/") ? NodePath.join(home, path.slice(1)) : path;
  if (NodePath.isAbsolute(expanded)) return NodePath.normalize(expanded);
  return cwd === undefined ? undefined : NodePath.resolve(cwd, expanded);
};

const pathCandidates = (
  paths: ReadonlyArray<string> | undefined,
  cwd: string | undefined,
  { home, realPaths }: Places,
): Candidates =>
  (paths ?? []).map((path) => {
    const places = realPaths.get(path) ?? [];
    const absolute = absolutePath(path, cwd, home);
    return { forms: [path, ...(absolute === undefined ? [] : [absolute]), ...places], places };
  });

function candidates(field: Field, call: GuardCall, places: Places): Candidates {
  switch (field) {
    case "command":
      return call.command === undefined
        ? []
        : [
            candidate(call.command),
            ...guardCommandSegments(call.command).map((segment) => candidate(segment)),
          ];
    case "path":
      return pathCandidates([...(call.paths ?? []), ...(call.writePaths ?? [])], call.cwd, places);
    case "writePath":
      return pathCandidates(call.writePaths, call.cwd, places);
    case "mcpTool":
      return call.mcpTool === undefined
        ? []
        : [
            candidate(
              call.mcpTool,
              ...(call.mcpServer ? [`${call.mcpServer}/${call.mcpTool}`] : []),
            ),
          ];
    case "tool":
      return [candidate(call.tool)];
    case "any":
      return [candidate(JSON.stringify(call.raw) ?? "")];
  }
}

const fieldsOf = (match: Patterns) => Object.entries(match) as ReadonlyArray<[Field, RegExp]>;
const hits = (forms: ReadonlyArray<string>, regex: RegExp) =>
  forms.some((form) => regex.test(form));

const allHit = (places: ReadonlyArray<string>, regex: RegExp) =>
  places.length > 0 && places.every((place) => regex.test(place));

const matches = (match: Patterns, call: GuardCall, places: Places) =>
  fieldsOf(match).every(([field, regex]) =>
    candidates(field, call, places).some(({ forms }) => hits(forms, regex)),
  );

/**
 * `unless` has to hit everything that made the rule match, so a harmless half of a chained
 * command (`rm -rf x && echo --dry-run`) or a second, harmless path does not cancel the rule.
 */
const isExcused = (rule: CompiledRule, call: GuardCall, places: Places) =>
  rule.unless !== undefined &&
  fieldsOf(rule.unless).every(([field, regex]) => {
    const all = candidates(field, call, places);
    const rulePattern = rule.match[field];
    const [whole, ...segments] = all;
    const parts = field === "command" ? segments : all;
    const matched =
      rulePattern === undefined ? parts : parts.filter(({ forms }) => hits(forms, rulePattern));
    const decisive =
      matched.length > 0 || field !== "command" || whole === undefined ? matched : [whole];
    return (
      decisive.length > 0 &&
      decisive.every(({ forms, places }) =>
        places === undefined ? hits(forms, regex) : allHit(places, regex),
      )
    );
  });

const isCommandAllowed = (command: string, allowed: ReadonlyArray<RegExp>) => {
  // A redirect, command substitution or process substitution hides work from the patterns.
  if (/>|\$\(|`|<\(/u.test(command)) return false;
  const segments = guardCommandSegments(command);
  return (
    segments.length > 0 && segments.every((segment) => allowed.some((regex) => regex.test(segment)))
  );
};

/** Tested where the file really is, so neither `allowed/../elsewhere` nor a link gets out. */
const areWritesAllowed = (seat: CompiledSeat, call: GuardCall, { realPaths }: Places) => {
  const written = call.writePaths ?? [];
  return (
    written.length > 0 &&
    written.every((path) => {
      const places = realPaths.get(path) ?? [];
      return (
        places.length > 0 &&
        places.every((place) => seat.allowedWrites.some((regex) => regex.test(place)))
      );
    })
  );
};

/** What a command counts for against `maxPerTurn`: each part of a chain is one. */
export const guardCommandCount = (command: string) =>
  Math.max(1, guardCommandSegments(command).length);

function seatLock(
  seat: CompiledSeat,
  call: GuardCall,
  commandsUsed: number,
  places: Places,
): { readonly what: string; readonly detail: string } | undefined {
  if (call.kind === "write" && seat.write === "deny" && !areWritesAllowed(seat, call, places)) {
    return { what: "write", detail: "This seat writes no files." };
  }
  if (call.kind !== "command") return undefined;
  if (
    seat.allowedCommands !== undefined &&
    !isCommandAllowed(call.command ?? "", seat.allowedCommands)
  ) {
    return { what: "command", detail: "This seat may not run that command." };
  }
  // A patch sent through the shell is a file edit. A redirect is a command, for `commands.allow`.
  const redirected = new Set(guardCommandWrites(call.command ?? ""));
  const writePaths = (call.writePaths ?? []).filter((path) => !redirected.has(path));
  if (
    seat.write === "deny" &&
    writePaths.length > 0 &&
    !areWritesAllowed(seat, { ...call, writePaths }, places)
  ) {
    return { what: "write", detail: "This seat writes no files." };
  }
  const max = seat.commands?.maxPerTurn;
  return max !== undefined && commandsUsed + guardCommandCount(call.command ?? "") > max
    ? {
        what: "max-commands",
        detail: `This seat runs at most ${max} commands a turn, and each part of a chain is one.`,
      }
    : undefined;
}

/**
 * Any matching deny, else the seat's lock, else any matching ask, else allow. The lock comes before
 * the asks so that approving a rule's question can never carry a call past what the seat may do.
 */
export function evaluateGuard(input: {
  readonly guard: CompiledGuard;
  readonly call: GuardCall;
  readonly seat: string | undefined;
  /** Commands the thread's turn has already been let run. */
  readonly commandsUsed: number;
  readonly places: Places;
}): GuardDecision {
  const { guard, call, places } = input;
  const seatPart = input.seat === undefined ? {} : { seat: input.seat };
  const matching = guard.rules.filter(
    (rule) =>
      (rule.seats === undefined || (input.seat !== undefined && rule.seats.includes(input.seat))) &&
      matches(rule.match, call, places) &&
      !isExcused(rule, call, places),
  );
  const denied = matching.find(({ verdict }) => verdict === "deny");
  if (denied !== undefined) {
    return { verdict: "deny", ruleId: denied.id, reason: denied.reason, ...seatPart };
  }
  const seat = guard.seats.find(({ name }) => name === input.seat);
  const lock = seat && seatLock(seat, call, input.commandsUsed, places);
  if (seat !== undefined && lock !== undefined) {
    return {
      verdict: "deny",
      ruleId: `seat:${seat.name}:${lock.what}`,
      reason: seat.reason === undefined ? lock.detail : `${lock.detail} ${seat.reason}`,
      seat: seat.name,
    };
  }
  if (call.unresolved) {
    return {
      verdict: "ask",
      ruleId: "unknown-target",
      reason: "This call runs another tool and does not say which.",
      ...seatPart,
    };
  }
  const asked = matching[0];
  return asked === undefined
    ? { verdict: "allow" }
    : { verdict: asked.verdict, ruleId: asked.id, reason: asked.reason, ...seatPart };
}
