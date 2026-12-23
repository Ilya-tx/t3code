import { delegateRoleTag } from "@t3tools/contracts/agentChat";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { layoutSeats } from "./agentSeats.layout";
import {
  assignSeats,
  frontDoorTag,
  isFallbackModel,
  moveFrontDoor,
  projectJob,
  type SeatMap,
  seatThread,
  type SeatThread,
} from "./agentSeats.logic";

const NOW = Date.parse("2026-03-01T12:00:00.000Z");
const MIN = 60_000;
const DESKTOP = EnvironmentId.make("env-desktop");
const BUILD_BOX = EnvironmentId.make("env-build-box");

type Seed = Partial<SeatThread> & { readonly parent?: string; readonly minutesAgo?: number };

function seat(id: string, { parent, minutesAgo = 1, ...overrides }: Seed = {}): SeatThread {
  return {
    environmentId: DESKTOP,
    threadId: ThreadId.make(id),
    title: id,
    model: "Model",
    modelSlug: "model",
    effort: null,
    status: "running",
    parentThreadId: parent ?? null,
    delegatedFrom: null,
    role: null,
    frontDoor: false,
    settled: false,
    job: { key: "project:app", label: "app" },
    createdAt: "2026-03-01T08:00:00.000Z",
    updatedAt: new Date(NOW - minutesAgo * MIN).toISOString(),
    ...overrides,
  };
}

const LIB = { key: "project:lib", label: "lib" };

/** The map as thread ids: `lead@job`, then each worker with its helpers. */
function summary(map: SeatMap) {
  const id = (thread: SeatThread) => String(thread.threadId);
  return {
    frontDoor: map.frontDoor && id(map.frontDoor),
    runners: map.runners.map(id),
    gate: map.gate.map(id),
    jobs: Object.fromEntries(
      map.jobs.map(({ job, lead, workers }) => [
        `${id(lead)}@${job.label}`,
        Object.fromEntries(workers.map(({ thread, helpers }) => [id(thread), helpers.map(id)])),
      ]),
    ),
  };
}

const EMPTY = { frontDoor: null, runners: [], gate: [], jobs: {} };
const door = seat("door", { frontDoor: true });

const CASES: ReadonlyArray<{
  readonly name: string;
  readonly threads: ReadonlyArray<SeatThread>;
  readonly expected: ReturnType<typeof summary>;
}> = [
  { name: "no threads", threads: [], expected: EMPTY },
  { name: "front door only", threads: [door], expected: { ...EMPTY, frontDoor: "door" } },
  {
    name: "an idle front door keeps its seat however long it rests",
    threads: [seat("door", { frontDoor: true, status: "done", settled: true, minutesAgo: 9999 })],
    expected: { ...EMPTY, frontDoor: "door" },
  },
  {
    name: "a job with workers and helpers",
    threads: [
      seat("lead"),
      seat("build-a", { parent: "lead" }),
      seat("build-b", { parent: "lead" }),
      seat("find", { parent: "build-a" }),
      seat("find-deeper", { parent: "find" }),
    ],
    expected: {
      ...EMPTY,
      jobs: { "lead@app": { "build-a": ["find", "find-deeper"], "build-b": [] } },
    },
  },
  {
    name: "the front door's lookups run beside it, and what it hands off leads a job",
    threads: [
      door,
      seat("lookup", { parent: "door" }),
      seat("research", { parent: "door", role: "research" }),
      seat("lead", { parent: "door" }),
      seat("build", { parent: "lead" }),
      seat("solo-build", { parent: "door", role: "implementation", job: LIB }),
    ],
    expected: {
      ...EMPTY,
      frontDoor: "door",
      runners: ["lookup", "research"],
      jobs: { "lead@app": { build: [] }, "solo-build@lib": {} },
    },
  },
  {
    name: "a review thread in the gate, by role or by title, with what it started",
    threads: [
      seat("lead"),
      seat("build", { parent: "lead" }),
      seat("judge", { parent: "lead", role: "review" }),
      seat("judge-helper", { parent: "judge" }),
      seat("tests", { parent: "build", role: "test" }),
      seat("titled", { parent: "lead", title: "Review the parser" }),
      seat("builds-a-review-page", {
        parent: "lead",
        title: "Review page",
        role: "implementation",
      }),
    ],
    expected: {
      ...EMPTY,
      gate: ["judge", "judge-helper", "tests", "titled"],
      jobs: { "lead@app": { build: [], "builds-a-review-page": [] } },
    },
  },
  {
    name: "a chat the owner opened themselves is never the gate",
    threads: [seat("chat", { title: "Review my plan" })],
    expected: { ...EMPTY, jobs: { "chat@app": {} } },
  },
  {
    name: "two jobs on two machines",
    threads: [
      seat("lib-lead", { environmentId: BUILD_BOX, job: LIB }),
      seat("lib-build", { environmentId: BUILD_BOX, job: LIB, parent: "lib-lead" }),
      seat("app-lead"),
      seat("app-build", { parent: "app-lead" }),
    ],
    expected: {
      ...EMPTY,
      jobs: { "app-lead@app": { "app-build": [] }, "lib-lead@lib": { "lib-build": [] } },
    },
  },
  {
    name: "a delegate on another machine stays under the thread that sent it",
    threads: [
      seat("lead"),
      seat("far-build", {
        environmentId: BUILD_BOX,
        delegatedFrom: { environmentId: DESKTOP, threadId: "lead", title: "lead" },
      }),
    ],
    expected: { ...EMPTY, jobs: { "lead@app": { "far-build": [] } } },
  },
  {
    name: "a thread whose parent is gone leads its own job",
    threads: [seat("orphan", { parent: "deleted" }), seat("helper", { parent: "orphan" })],
    expected: { ...EMPTY, jobs: { "orphan@app": { helper: [] } } },
  },
  {
    name: "a delegate whose sender's machine is unreachable leads its own job",
    threads: [
      seat("far", {
        delegatedFrom: { environmentId: BUILD_BOX, threadId: "elsewhere", title: "Elsewhere" },
      }),
    ],
    expected: { ...EMPTY, jobs: { "far@app": {} } },
  },
  {
    name: "a job with no lead takes its latest thread, and the rest work beside it",
    threads: [seat("older", { minutesAgo: 30 }), seat("latest", { minutesAgo: 2 })],
    expected: { ...EMPTY, jobs: { "latest@app": { older: [] } } },
  },
  {
    name: "idle threads leave, except above one at work and a child that just ended",
    threads: [
      seat("lead", { status: "done", minutesAgo: 9999 }),
      seat("build", { parent: "lead" }),
      seat("done-build", { parent: "lead", status: "done", minutesAgo: 90 }),
      seat("just-failed", { parent: "lead", status: "failed", settled: true, minutesAgo: 10 }),
      seat("old-chat", { status: "done", minutesAgo: 9999, job: LIB }),
      seat("settled-chat", { status: "done", settled: true, job: LIB }),
    ],
    expected: { ...EMPTY, jobs: { "lead@app": { build: [], "just-failed": [] } } },
  },
];

describe("assignSeats", () => {
  it.each(CASES)("$name", ({ threads, expected }) => {
    expect(summary(assignSeats(threads, NOW))).toEqual(expected);
    expect(summary(assignSeats(threads.toReversed(), NOW))).toEqual({
      ...expected,
      // Runners keep the order the app lists them in.
      runners: expect.arrayContaining([...expected.runners]),
    });
  });
});

describe("thread tags", () => {
  const parent = ThreadId.make(`thread-${"a".repeat(60)}`);
  const child = ThreadId.make(`thread-${"b".repeat(60)}`);
  const read = (id: ThreadId, tags: Array<string>) => {
    const shell = makeThreadFixture({ id });
    return seatThread(
      { ...shell, source: { ...shell.source, tags } },
      { model: "Model", effort: null, job: LIB },
    );
  };

  it("marks only the thread it names, so a child that inherits it is not a second front door", () => {
    const tags = [frontDoorTag(parent)];
    expect(tags[0]!.length).toBeLessThanOrEqual(64);
    expect(read(parent, tags)?.frontDoor).toBe(true);
    expect(read(child, tags)?.frontDoor).toBe(false);
  });

  it("reads a delegate's own role past the one it inherits", () => {
    const tags = [delegateRoleTag("implementation", parent), delegateRoleTag("review", child)];
    expect(read(child, tags)?.role).toBe("review");
  });
});

describe("moveFrontDoor", () => {
  it.each([
    ["clears every mark before it sets the new one", "new", "", ["-a", "-b", "+new"], false],
    ["only clears", null, "", ["-a", "-b"], false],
    ["sets nothing when a clear fails", "new", "-b", ["-a", "-b"], true],
    ["reports a mark that fails", "new", "+new", ["-a", "-b", "+new"], true],
  ])("%s", async (_name, next, failing, expected, fails) => {
    const calls: Array<string> = [];
    const failed = await moveFrontDoor(["a", "b"], next, async (thread, tagged) => {
      const call = `${tagged ? "+" : "-"}${thread}`;
      await Promise.resolve();
      calls.push(call);
      return call === failing ? call : null;
    });
    expect(calls).toEqual(expected);
    expect(failed).toBe(fails ? failing : null);
  });
});

describe("projectJob", () => {
  const key = (environmentId: EnvironmentId, workspaceRoot: string, repository?: string) =>
    projectJob({
      environmentId,
      id: ProjectId.make("project"),
      workspaceRoot,
      title: "App",
      repositoryIdentity: repository
        ? {
            canonicalKey: repository,
            locator: { source: "git-remote", remoteName: "origin", remoteUrl: repository },
          }
        : null,
    }).key;

  it("tells unrelated folders of one name apart and joins one repository's", () => {
    const keys = [
      key(DESKTOP, "/work/app"),
      key(DESKTOP, "/home/app"),
      key(BUILD_BOX, "/work/app"),
      key(DESKTOP, "/one/app", "git.test/one/app"),
      key(DESKTOP, "/two/app", "git.test/two/app"),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(key(BUILD_BOX, "/srv/app", "git.test/one/app")).toBe(keys[3]);
  });
});

describe("isFallbackModel", () => {
  it.each([
    ["judge-2", null, false],
    ["judge-2", "judge-2", false],
    ["vendor/Judge-2[1m]", "judge-2", false],
    ["judge-2-mini", "judge-2", true],
  ] as const)("%s against %s: %s", (model, expected, fallback) => {
    expect(
      isFallbackModel(model, expected === null ? null : { model: expected, effort: "high" }),
    ).toBe(fallback);
  });
});

describe("layoutSeats", () => {
  const busy = [
    door,
    ...Array.from({ length: 5 }, (_, index) => seat(`run-${index}`, { parent: "door" })),
    ...Array.from({ length: 4 }, (_, index) => seat(`judge-${index}`, { role: "review" })),
    ...["app", "lib", "docs"].flatMap((label) => [
      seat(`${label}-lead`, { job: { key: label, label } }),
      ...Array.from({ length: 8 }, (_, index) =>
        seat(`${label}-${index}`, { parent: `${label}-lead` }),
      ),
      ...Array.from({ length: 5 }, (_, index) =>
        seat(`${label}-help-${index}`, { parent: `${label}-1` }),
      ),
    ]),
  ];

  it.each(
    [390, 640, 780, 1100, 1440, 2200].flatMap((width) => [
      { width, threads: [] as ReadonlyArray<SeatThread>, what: "empty" },
      { width, threads: busy, what: "busy" },
    ]),
  )("keeps every box of an $what map apart and inside $width px", ({ width, threads }) => {
    const layout = layoutSeats(assignSeats(threads, NOW), width, new Set());
    const rects = [...layout.boxes, ...layout.folds];
    for (const [index, rect] of rects.entries()) {
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(layout.height);
      for (const other of rects.slice(index + 1)) {
        const apart =
          rect.x + rect.width <= other.x ||
          other.x + other.width <= rect.x ||
          rect.y + rect.height <= other.y ||
          other.y + other.height <= rect.y;
        expect(apart, `${rect.id} overlaps ${other.id}`).toBe(true);
      }
    }
  });
});

it("P2 inherited simultaneous moves leave one front door", async () => {
  const doors = new Set(["old"]);
  const snapshot = [...doors];
  const mark = async (id: string, tagged: boolean) => {
    if (tagged) doors.add(id);
    else doors.delete(id);
    return null;
  };
  const results = await Promise.all(
    ["left", "right"].map((id) => moveFrontDoor(snapshot, id, mark)),
  );
  expect(results).toContain(null);
  expect(doors.has("old")).toBe(false);
  expect([...doors]).toHaveLength(1);
});
