import { isActiveStatus } from "../agentsMap/agentsMap.logic";
import { type SeatKind, seatKey, type SeatMap, type SeatThread } from "./agentSeats.logic";

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SeatBox extends Rect {
  readonly id: string;
  readonly kind: "you" | SeatKind;
  /** Null draws the seat empty. */
  readonly thread: SeatThread | null;
  /** The job an orchestrator leads. */
  readonly jobLabel: string | null;
}

/** Stands in for the seats a long list folds away, or folds them again. */
export interface SeatFold extends Rect {
  readonly id: string;
  readonly hidden: number;
}

export interface SeatLayout {
  readonly height: number;
  /** In reading order. */
  readonly boxes: ReadonlyArray<SeatBox>;
  readonly folds: ReadonlyArray<SeatFold>;
  /** SVG path data for the connectors. */
  readonly lines: ReadonlyArray<string>;
}

const BOX_MIN = 224;
const BOX_MAX = 256;
const BOX_HEIGHT = 106;
const YOU = { width: 112, height: 36 };
const FOLD_HEIGHT = 28;
/** Between neighbours in a row. */
const GAP = 20;
/** Between layers. */
const LAYER_GAP = 44;
/** Between the boxes of one stack. */
const STACK_GAP = 12;
const SIDE_GAP_MAX = 72;
const INDENT = 20;
const ELBOW = 9;
const PAD = 24;
const NARROW_PAD = 16;
const NARROW_MAX = 480;
const SIDE_LIMIT = 3;
const WORKER_LIMIT = 6;
const HELPER_LIMIT = 3;

type Entry = { readonly thread: SeatThread | null; readonly id: string };
interface WorkerPlan extends Entry {
  readonly helpers: List;
}
interface JobPlan extends Entry {
  readonly label: string | null;
  readonly workers: List<WorkerPlan>;
}
interface List<E extends Entry = Entry> {
  readonly entries: ReadonlyArray<E>;
  readonly fold: { readonly id: string; readonly hidden: number } | null;
}

function list<E extends Entry>(
  all: ReadonlyArray<E>,
  id: string,
  limit: number,
  expanded: ReadonlySet<string>,
): List<E> {
  if (all.length <= limit) return { entries: all, fold: null };
  if (expanded.has(id)) return { entries: all, fold: { id, hidden: 0 } };
  // Seats at work are never the ones folded away while an idle one shows.
  const kept = new Set(
    all
      .toSorted(
        (left, right) =>
          Number(right.thread !== null && isActiveStatus(right.thread.status)) -
          Number(left.thread !== null && isActiveStatus(left.thread.status)),
      )
      .slice(0, limit),
  );
  return {
    entries: all.filter((entry) => kept.has(entry)),
    fold: { id, hidden: all.length - limit },
  };
}

/** What to draw: the seats as assigned, plus an empty one for each layer nobody sits in. */
function planSeats(seats: SeatMap, expanded: ReadonlySet<string>) {
  const empty = (id: string): Entry => ({ id: `empty:${id}`, thread: null });
  const entry = (thread: SeatThread): Entry => ({ id: seatKey(thread), thread });
  const side = (threads: ReadonlyArray<SeatThread>, id: string) =>
    list(threads.length === 0 ? [empty(id)] : threads.map(entry), id, SIDE_LIMIT, expanded);

  const workers = seats.jobs.flatMap((job) => job.workers);
  const noHelpers = workers.every((worker) => worker.helpers.length === 0);
  const emptyHelpers: List = { entries: [empty("helper")], fold: null };
  const emptyWorkers: List<WorkerPlan> = {
    entries: [{ ...empty("worker"), helpers: emptyHelpers }],
    fold: null,
  };
  const jobs = seats.jobs.map(({ job, lead, workers: team }, index): JobPlan => {
    const id = seatKey(lead);
    return {
      ...entry(lead),
      label: job.label,
      workers:
        workers.length === 0 && index === 0
          ? emptyWorkers
          : list(
              team.map((worker): WorkerPlan => ({
                ...entry(worker.thread),
                helpers:
                  noHelpers && worker === workers[0]
                    ? emptyHelpers
                    : list(
                        worker.helpers.map(entry),
                        `helpers:${seatKey(worker.thread)}`,
                        HELPER_LIMIT,
                        expanded,
                      ),
              })),
              `workers:${id}`,
              WORKER_LIMIT,
              expanded,
            ),
    };
  });
  return {
    frontDoor: seats.frontDoor === null ? empty("front-door") : entry(seats.frontDoor),
    runners: side(seats.runners, "runner"),
    gate: side(seats.gate, "gate"),
    jobs:
      jobs.length > 0
        ? jobs
        : [{ ...empty("orchestrator"), label: null, workers: emptyWorkers } satisfies JobPlan],
  };
}

const centre = (rect: Rect) => rect.x + rect.width / 2;
const middle = (rect: Rect) => rect.y + rect.height / 2;
const bottom = (rect: Rect) => rect.y + rect.height;
/** Half-pixel centres keep a one-pixel line one pixel wide. */
const px = (value: number) => Math.floor(value) + 0.5;

/**
 * Places every seat for a panel `width` pixels wide. Three or more columns give the layered map,
 * with the runner and the gate beside the front door; fewer give the same tree as an outline.
 */
export function layoutSeats(
  seats: SeatMap,
  width: number,
  expanded: ReadonlySet<string>,
): SeatLayout {
  const plan = planSeats(seats, expanded);
  const boxes: Array<SeatBox> = [];
  const folds: Array<SeatFold> = [];
  const lines: Array<string> = [];

  const box = (
    kind: SeatBox["kind"],
    entry: Entry,
    rect: Rect,
    jobLabel: string | null = null,
  ): SeatBox => {
    const placed = { ...rect, id: entry.id, kind, thread: entry.thread, jobLabel };
    boxes.push(placed);
    return placed;
  };
  const fold = (of: List, x: number, y: number, boxWidth: number) => {
    if (of.fold !== null) folds.push({ ...of.fold, x, y, width: boxWidth, height: FOLD_HEIGHT });
  };
  /** A trunk down the parent's left edge with a tick to each child. */
  const elbow = (parent: Rect, children: ReadonlyArray<Rect>) => {
    const last = children.at(-1);
    if (last === undefined) return;
    const x = px(parent.x + ELBOW);
    lines.push(`M${x} ${bottom(parent)}V${px(middle(last))}`);
    for (const child of children) lines.push(`M${x} ${px(middle(child))}H${child.x}`);
  };
  /** A drop from the parent to a rail over each row of children; later rails hang off `gutter`. */
  const rails = (parent: Rect, rows: ReadonlyArray<ReadonlyArray<Rect>>, gutter: number) => {
    const from = px(centre(parent));
    rows.forEach((row, index) => {
      const rail = px(row[0]!.y - LAYER_GAP / 2);
      const xs = row.map((rect) => px(centre(rect)));
      if (index === 0) {
        lines.push(`M${from} ${bottom(parent)}V${rail}`);
        xs.push(from);
      }
      if (rows.length > 1) xs.push(px(gutter));
      lines.push(`M${Math.min(...xs)} ${rail}H${Math.max(...xs)}`);
      for (const rect of row) lines.push(`M${px(centre(rect))} ${rail}V${rect.y}`);
    });
    if (rows.length > 1) {
      const railOf = (row: ReadonlyArray<Rect>) => px(row[0]!.y - LAYER_GAP / 2);
      lines.push(`M${px(gutter)} ${railOf(rows[0]!)}V${railOf(rows.at(-1)!)}`);
    }
  };

  const columns = Math.floor((width - 2 * PAD + GAP) / (BOX_MIN + GAP));
  if (columns < 3) {
    const span = Math.min(width, NARROW_MAX) - 2 * NARROW_PAD;
    const left = Math.floor((width - span) / 2);
    let y = NARROW_PAD;
    const row = (kind: SeatKind, entry: Entry, depth: number, jobLabel: string | null = null) => {
      const indent = depth * INDENT;
      const rect = { x: left + indent, y, width: span - indent, height: BOX_HEIGHT };
      y += BOX_HEIGHT + STACK_GAP;
      return box(kind, entry, rect, jobLabel);
    };
    const rest = (of: List, depth: number) => {
      if (of.fold === null) return;
      fold(of, left + depth * INDENT, y, span - depth * INDENT);
      y += FOLD_HEIGHT + STACK_GAP;
    };
    const you = box(
      "you",
      { id: "you", thread: null },
      { ...YOU, x: Math.floor(width / 2 - YOU.width / 2), y },
    );
    y = bottom(you) + LAYER_GAP / 2;
    const door = row("front-door", plan.frontDoor, 0);
    lines.push(`M${px(centre(you))} ${bottom(you)}V${door.y}`);
    const reports: Array<Rect> = [];
    for (const entry of plan.runners.entries) reports.push(row("runner", entry, 1));
    rest(plan.runners, 1);
    for (const entry of plan.gate.entries) reports.push(row("gate", entry, 1));
    rest(plan.gate, 1);
    for (const job of plan.jobs) {
      const lead = row("orchestrator", job, 1, job.label);
      reports.push(lead);
      const team = job.workers.entries.map((entry) => {
        const worker = row("worker", entry, 2);
        elbow(
          worker,
          entry.helpers.entries.map((helper) => row("helper", helper, 3)),
        );
        rest(entry.helpers, 3);
        return worker;
      });
      rest(job.workers, 2);
      elbow(lead, team);
    }
    elbow(door, reports);
    return { height: y - STACK_GAP + NARROW_PAD, boxes, folds, lines };
  }

  const boxWidth = Math.min(BOX_MAX, Math.floor((width - 2 * PAD - (columns - 1) * GAP) / columns));
  const size = { width: boxWidth, height: BOX_HEIGHT };
  const mid = Math.floor(width / 2);
  const you = box(
    "you",
    { id: "you", thread: null },
    { ...YOU, x: mid - Math.floor(YOU.width / 2), y: PAD },
  );
  const doorY = bottom(you) + LAYER_GAP / 2;
  const door = box("front-door", plan.frontDoor, {
    ...size,
    x: mid - Math.floor(boxWidth / 2),
    y: doorY,
  });
  lines.push(`M${px(centre(you))} ${bottom(you)}V${door.y}`);

  const sideGap = Math.min(SIDE_GAP_MAX, Math.floor((width - 2 * PAD - 3 * boxWidth) / 2));
  const side = (kind: "runner" | "gate", of: List) => {
    const x = kind === "runner" ? door.x - sideGap - boxWidth : door.x + boxWidth + sideGap;
    const stack = of.entries.map((entry, index) =>
      box(kind, entry, { ...size, x, y: doorY + index * (BOX_HEIGHT + STACK_GAP) }),
    );
    const end = bottom(stack.at(-1)!);
    fold(of, x, end + STACK_GAP, boxWidth);
    const [near, far] = kind === "runner" ? [x + boxWidth, door.x] : [x, door.x + boxWidth];
    const trunk = px((near + far) / 2);
    lines.push(`M${far} ${px(middle(door))}H${near}`);
    for (const rect of stack.slice(1)) {
      lines.push(`M${trunk} ${px(middle(door))}V${px(middle(rect))}H${near}`);
    }
    return of.fold === null ? end : end + STACK_GAP + FOLD_HEIGHT;
  };
  let y = Math.max(side("runner", plan.runners), side("gate", plan.gate)) + LAYER_GAP;

  // One column per job keeps the orchestrators in one layer; spare columns go to the widest teams.
  const jobRows: Array<Array<{ readonly job: JobPlan; span: number }>> = [];
  for (let start = 0; start < plan.jobs.length; start += columns) {
    const row = plan.jobs.slice(start, start + columns).map((job) => ({ job, span: 1 }));
    for (let spare = columns - row.length; spare > 0; spare -= 1) {
      const widest = row.reduce((best, slot) =>
        slot.job.workers.entries.length / slot.span > best.job.workers.entries.length / best.span
          ? slot
          : best,
      );
      if (widest.job.workers.entries.length <= widest.span) break;
      widest.span += 1;
    }
    jobRows.push(row);
  }
  const leadRows: Array<ReadonlyArray<Rect>> = [];
  let jobsLeft = mid;
  for (const jobRow of jobRows) {
    const slots = jobRow.reduce((sum, slot) => sum + slot.span, 0);
    let x = mid - Math.floor((slots * boxWidth + (slots - 1) * GAP) / 2);
    jobsLeft = Math.min(jobsLeft, x);
    let rowBottom = y + BOX_HEIGHT;
    leadRows.push(
      jobRow.map(({ job, span }) => {
        const left = x;
        const jobWidth = span * boxWidth + (span - 1) * GAP;
        x += jobWidth + GAP;
        const lead = box(
          "orchestrator",
          job,
          { ...size, x: left + Math.floor((jobWidth - boxWidth) / 2), y },
          job.label,
        );
        const teamRows: Array<ReadonlyArray<Rect>> = [];
        // A team in one column hangs off its lead as helpers hang off their worker.
        const stacked = span === 1 && job.workers.entries.length > 1;
        const inset = stacked ? INDENT : 0;
        const teamGap = stacked ? STACK_GAP : LAYER_GAP;
        let teamY = bottom(lead) + teamGap;
        for (let start = 0; start < job.workers.entries.length; start += span) {
          let teamBottom = teamY + BOX_HEIGHT;
          teamRows.push(
            job.workers.entries.slice(start, start + span).map((entry, column) => {
              const worker = box("worker", entry, {
                x: left + inset + column * (boxWidth + GAP),
                y: teamY,
                width: boxWidth - inset,
                height: BOX_HEIGHT,
              });
              const helperX = worker.x + INDENT;
              const helpers = entry.helpers.entries.map((helper, index) =>
                box("helper", helper, {
                  x: helperX,
                  y: bottom(worker) + STACK_GAP + index * (BOX_HEIGHT + STACK_GAP),
                  width: worker.width - INDENT,
                  height: BOX_HEIGHT,
                }),
              );
              elbow(worker, helpers);
              const end = bottom(helpers.at(-1) ?? worker);
              fold(entry.helpers, helperX, end + STACK_GAP, worker.width - INDENT);
              teamBottom = Math.max(
                teamBottom,
                entry.helpers.fold === null ? end : end + STACK_GAP + FOLD_HEIGHT,
              );
              return worker;
            }),
          );
          teamY = teamBottom + teamGap;
        }
        if (stacked) elbow(lead, teamRows.flat());
        else if (teamRows.length > 0) rails(lead, teamRows, left - GAP / 2);
        let jobBottom = teamRows.length > 0 ? teamY - teamGap : bottom(lead);
        if (job.workers.fold !== null) {
          fold(job.workers, left, jobBottom + STACK_GAP, jobWidth);
          jobBottom += STACK_GAP + FOLD_HEIGHT;
        }
        rowBottom = Math.max(rowBottom, jobBottom);
        return lead;
      }),
    );
    y = rowBottom + LAYER_GAP;
  }
  rails(door, leadRows, Math.max(PAD / 2, jobsLeft - GAP / 2));
  return { height: y - LAYER_GAP + PAD, boxes, folds, lines };
}
