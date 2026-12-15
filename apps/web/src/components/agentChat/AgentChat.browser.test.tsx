import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { buildAgentChatSnapshot } from "./agentChat.logic";
import { AgentChatPage } from "./AgentChatPage";
import { AgentSeatMap, FrontDoorMenu } from "./AgentSeatMap";
import type { SeatThread } from "./agentSeats.logic";
import type {
  AgentChatActions,
  AgentChatMember,
  AgentChatMessage,
  AgentChatRoom,
  AgentChatSnapshot,
} from "./types";

const ENV_A = EnvironmentId.make("env-laptop");
const ENV_B = EnvironmentId.make("env-buildbox");

function member(
  id: string,
  name: string,
  tier: AgentChatMember["tier"],
  overrides: Partial<AgentChatMember> = {},
): AgentChatMember {
  return {
    id,
    key: id,
    name,
    initials: name
      .split(" ")
      .map((word) => word[0])
      .join("")
      .slice(0, 2),
    tier,
    roleLabel: tier,
    model: "Sonnet 5.5",
    hostLabel: "laptop",
    environmentId: ENV_A,
    threadId: ThreadId.make(`thread-${id}`),
    projectSlug: "api-service",
    status: "running",
    needsAttention: false,
    isContractor: false,
    isRemote: false,
    lastSyncAgoSec: 12,
    locks: [],
    ...overrides,
  };
}

const MEMBERS = [
  member("orchestrator", "Release Orchestrator", "chief-orch", { roleLabel: "Orchestrator" }),
  member("docs-lead", "Docs Lead", "senior-lead", {
    roleLabel: "Lead",
    status: "waiting",
    needsAttention: true,
    pendingApprovalId: "approval-1",
    pendingApprovalSummary: "Run the release script",
  }),
  member("builder", "Builder One", "helper", {
    roleLabel: "Helper",
    hostLabel: "buildbox",
    environmentId: ENV_B,
    isRemote: true,
    currentGoal: "Write the changelog",
    providerInstanceId: "primary-main",
  }),
  member("spec-reader", "Spec Reader", "reader", { roleLabel: "Reader", status: "done" }),
  member("auditor", "Blind Auditor", "contractor", {
    roleLabel: "Contractor",
    isContractor: true,
    model: "Judge 6.2",
  }),
  member("solo-fixer", "Solo Fixer", "solo", { roleLabel: "Solo", projectSlug: "web-app" }),
];
const byId = new Map(MEMBERS.map((entry) => [entry.id, entry]));

const API_ROOM_MEMBERS = ["orchestrator", "docs-lead", "builder", "spec-reader", "auditor"];

const ROOMS: ReadonlyArray<AgentChatRoom> = [
  room(
    "live",
    "live",
    "Every agent on every connected machine",
    MEMBERS.map((entry) => entry.id),
  ),
  { ...room("needs-you", "needs-you", "Waiting on you", ["docs-lead"]), urgentCount: 1 },
  room("project:api-service", "api-service", "3 active", API_ROOM_MEMBERS, "project"),
  {
    ...room("swarm:api-service/release", "release", "Release swarm", ["docs-lead", "builder"]),
    kind: "swarm",
    parentRoomId: "project:api-service",
    isNested: true,
  },
  room("project:web-app", "web-app", "1 active", ["solo-fixer"], "project"),
];

function room(
  id: string,
  label: string,
  subtitle: string,
  memberIds: ReadonlyArray<string>,
  kind: AgentChatRoom["kind"] = id === "live" ? "live" : "needs-you",
): AgentChatRoom {
  return {
    id,
    kind,
    label,
    subtitle,
    unreadCount: 0,
    urgentCount: 0,
    activeCount: memberIds.length,
    memberIds,
  };
}

let minute = 0;
function message(
  id: string,
  senderId: string,
  roomIds: ReadonlyArray<string>,
  body: string,
  overrides: Partial<AgentChatMessage> = {},
): AgentChatMessage {
  const sender = byId.get(senderId)!;
  minute += 1;
  return {
    id,
    ts: new Date(Date.UTC(2026, 0, 1, 9, minute)).toISOString(),
    timeLabel: `09:${String(minute).padStart(2, "0")}`,
    roomIds,
    projectSlug: sender.projectSlug,
    mission: "release",
    senderId,
    senderName: sender.name,
    senderInitials: sender.initials,
    senderTier: sender.tier,
    senderRoleLabel: sender.roleLabel,
    hostLabel: sender.hostLabel,
    isSelf: false,
    isContractor: sender.isContractor,
    isRoutineHeartbeat: false,
    kind: "status",
    body,
    replyCount: 0,
    environmentId: sender.environmentId,
    threadId: sender.threadId,
    ...overrides,
  };
}

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const API = ["live", "project:api-service"];

const MESSAGES = [
  message("m-kickoff", "orchestrator", API, "Kickoff: ship the release by tonight."),
  message("m-approval", "docs-lead", ["live", "needs-you", "project:api-service"], "", {
    kind: "approval-request",
    approvalAction: {
      environmentId: ENV_A,
      threadId: ThreadId.make("thread-docs-lead"),
      requestId: "approval-1",
      kind: "approval",
      summary: "Run the release script",
      detail: "pnpm release --tag 1.2.0",
    },
  }),
  message("m-shot", "builder", API, "Settings page at phone width.", {
    kind: "status",
    media: {
      kind: "image",
      title: "Settings at 390px",
      caption: "No clipped labels.",
      url: PIXEL,
      badge: "0 OVERFLOW",
    },
  }),
  message("m-diff", "builder", API, "Changelog diff.", {
    kind: "verifier",
    verifier: { command: "vp test run", exitCode: 0 },
    media: {
      kind: "diff",
      title: "CHANGELOG.md",
      diffPreview: ["@@ -1,2 +1,3 @@", "+## 1.2.0", "-## Unreleased"],
    },
  }),
  message("m-pointer", "spec-reader", API, "Spec digest.", {
    kind: "pointer",
    pointer: {
      title: "Release spec digest",
      summaryLines: ["3 breaking changes", "2 migrations"],
      path: "docs/release.md",
    },
  }),
  message("m-unsafe", "auditor", API, "Audit screenshot.", {
    kind: "status",
    media: { kind: "image", title: "Unsafe link", url: "javascript:alert(1)" },
  }),
  message("m-solo", "solo-fixer", ["live", "project:web-app"], "Fixed the flaky login test."),
];

const SNAPSHOT: AgentChatSnapshot = {
  rooms: ROOMS,
  members: byId,
  messages: MESSAGES,
  context: {
    phase: "build",
    scaleMode: "balanced",
    activeCount: 4,
    projectCount: 2,
    locks: [{ path: "src/api/routes.ts", ownerId: "builder", ownerName: "Builder One" }],
    silentMembers: [],
    capAlerts: [],
    foldedHeartbeats: [],
    retiredHandoffs: [],
  },
  hostCount: 2,
  connectedHosts: ["laptop", "buildbox"],
  needsYouCount: 1,
  activeAgentCount: 4,
  boardConnected: true,
};

const actions = vi.hoisted(() => ({
  sendRoomMessage: vi.fn(async () => ({ routedTo: "Builder One" })),
  steerAgent: vi.fn(async () => {}),
  interruptAgent: vi.fn(async () => {}),
  stopAgentSession: vi.fn(async () => {}),
  changeAgentModel: vi.fn(async () => {}),
  respondToApproval: vi.fn(async () => {}),
  respondToUserInput: vi.fn(async () => {}),
  postBoardAction: vi.fn(async () => {}),
}));
const snapshotRef = vi.hoisted(() => ({ current: null as AgentChatSnapshot | null }));
const providersRef = vi.hoisted(() => ({ current: new Map<string, ReadonlyArray<unknown>>() }));

vi.mock("~/state/agentChat", () => ({
  useAgentChatSnapshot: () => snapshotRef.current,
  useAgentChatActions: (): AgentChatActions => actions,
  useAgentChatBadges: () => ({ runningCount: 0, needsYouCount: 0 }),
}));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironments: () => ({ environments: [] }),
  usePrimaryEnvironmentId: () => null,
  useEnvironmentProviders: () => providersRef.current,
  useEnvironmentMachines: () => new Map(),
}));

async function renderChat({
  width = 1280,
  height = 900,
  snapshot = SNAPSHOT,
}: { width?: number; height?: number; snapshot?: AgentChatSnapshot } = {}) {
  await page.viewport(width, height);
  snapshotRef.current = snapshot;
  for (const action of Object.values(actions)) action.mockClear();
  return render(
    <SidebarProvider>
      <AgentChatPage />
    </SidebarProvider>,
    { router: "/agents" },
  );
}

const heading = () => page.getByRole("heading", { level: 1 });
const drawer = () => page.getByTestId("agent-chat-profile-drawer");

describe("AgentChatPage", () => {
  it("opens on #live with the needs-you count and switches project rooms", async () => {
    await using screen = await renderChat();
    await expect.element(heading()).toHaveTextContent("live");
    const rooms = screen.getByRole("navigation", { name: "Agent rooms" });
    await expect
      .element(rooms.getByRole("button", { name: /needs-you/ }))
      .toHaveTextContent("needs-you1");
    await expect.element(screen.getByText("Kickoff: ship the release by tonight.")).toBeVisible();

    await userEvent.click(rooms.getByRole("button", { name: "web-app" }));
    await expect.element(heading()).toHaveTextContent("web-app");
    await expect.element(screen.getByText("Fixed the flaky login test.")).toBeVisible();
    await expect
      .element(screen.getByText("Kickoff: ship the release by tonight."))
      .not.toBeInTheDocument();

    await userEvent.click(rooms.getByRole("button", { name: "api-service" }));
    await expect.element(heading()).toHaveTextContent("api-service");
    await expect.element(screen.getByText("Fixed the flaky login test.")).not.toBeInTheDocument();
  });

  it("folds the mission context into a Details strip", async () => {
    await using screen = await renderChat();
    const details = screen.getByRole("button", { name: "Details" });
    await expect.element(details).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("File locks")).not.toBeInTheDocument();
    await userEvent.click(details);
    await expect.element(details).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("File locks")).toBeVisible();
    await expect.element(screen.getByText("src/api/routes.ts")).toBeVisible();
    await userEvent.click(details);
    await expect.element(screen.getByText("File locks")).not.toBeInTheDocument();
  });

  it("approves inline, then opens a profile from an avatar and steers the agent", async () => {
    await using screen = await renderChat();
    const stream = screen.getByRole("main", { name: "#live" });
    await expect
      .element(stream.getByTestId("approval-detail"))
      .toHaveTextContent("pnpm release --tag 1.2.0");
    await userEvent.click(stream.getByRole("button", { name: "Approve" }));
    await expect.poll(() => actions.respondToApproval.mock.calls.length).toBe(1);
    expect(actions.respondToApproval).toHaveBeenCalledWith({
      environmentId: ENV_A,
      threadId: "thread-docs-lead",
      requestId: "approval-1",
      decision: "accept",
    });
    await expect.element(stream.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();

    await userEvent.click(
      stream.getByRole("button", { name: "Open profile of Docs Lead" }).first(),
    );
    await expect.element(drawer()).toBeVisible();
    // The member knows an approval waits but not its command: no blind one-click approve.
    await expect
      .element(drawer().getByRole("button", { name: "Review & approve in thread" }))
      .toBeVisible();
    await expect.element(drawer().getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    await userEvent.fill(drawer().getByRole("textbox", { name: "Steer Docs Lead" }), "Wait for CI");
    await userEvent.click(drawer().getByRole("button", { name: "Send", exact: true }));
    await expect.poll(() => actions.steerAgent.mock.calls.length).toBe(1);
    expect(actions.steerAgent).toHaveBeenCalledWith(byId.get("docs-lead"), "Wait for CI", "steer");
  });

  it("autocompletes an @mention and sends it to the room", async () => {
    await using screen = await renderChat();
    const composer = screen.getByRole("combobox", { name: /Message #live/ });
    await userEvent.click(composer);
    await userEvent.keyboard("@bui");
    const options = screen.getByRole("listbox", { name: "Agents to mention" });
    await expect.element(options.getByRole("option", { name: /Builder One/ })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(composer).toHaveValue("@builder ");
    await userEvent.keyboard("please tag the release{Enter}");
    await expect.poll(() => actions.sendRoomMessage.mock.calls.length).toBe(1);
    expect(actions.sendRoomMessage).toHaveBeenCalledWith({
      roomId: "live",
      text: "@builder please tag the release",
      mode: "steer",
      mentionMemberIds: ["builder"],
      targetMember: null,
    });
    await expect.element(screen.getByText("Routed to Builder One", { exact: false })).toBeVisible();
  });

  it("shows visual proof as a gallery with a keyboard lightbox", async () => {
    await using screen = await renderChat();
    await userEvent.click(screen.getByRole("button", { name: "Visuals", exact: true }));
    const gallery = screen.getByRole("list", { name: "Visual proof" });
    await expect.element(gallery).toBeVisible();
    expect(gallery.element().querySelectorAll("[data-testid=visual-proof]")).toHaveLength(4);
    await expect.element(gallery.getByText("0 OVERFLOW")).toBeVisible();
    await expect.element(gallery.getByText("EXIT 0")).toBeVisible();
    await expect.element(gallery.getByText("+## 1.2.0")).toBeVisible();
    const images = [...gallery.element().querySelectorAll("img")].map((img) => img.src);
    expect(images).toEqual([PIXEL]);

    await userEvent.click(gallery.getByRole("button", { name: "Open proof: Settings at 390px" }));
    const lightbox = page.getByTestId("proof-lightbox");
    await expect.element(lightbox).toBeVisible();
    await expect.element(lightbox.getByText("1 of 4")).toBeVisible();
    await expect.element(lightbox.getByText("No clipped labels.")).toBeVisible();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(lightbox.getByText("2 of 4")).toBeVisible();
    await expect.element(lightbox.getByRole("heading", { name: "CHANGELOG.md" })).toBeVisible();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(lightbox.getByText("1 of 4")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(lightbox).not.toBeInTheDocument();

    await userEvent.click(gallery.getByRole("button", { name: "Open proof: Release spec digest" }));
    await userEvent.click(lightbox.getByRole("button", { name: "Open profile" }));
    await expect.element(lightbox).not.toBeInTheDocument();
    await expect.element(drawer()).toBeVisible();
    await expect.element(drawer().getByText("Spec Reader")).toBeVisible();
  });

  it("shows an empty gallery for a room with no visual proof", async () => {
    await using screen = await renderChat();
    await userEvent.click(
      screen.getByRole("navigation", { name: "Agent rooms" }).getByRole("button", {
        name: "web-app",
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Visuals", exact: true }));
    await expect.element(screen.getByTestId("visual-proof-empty")).toBeVisible();
  });

  it.each([1280, 390])("draws every seat of an empty org at %i px", async (width) => {
    await using screen = await renderChat({ width });
    await userEvent.click(screen.getByRole("button", { name: "Org", exact: true }));
    const map = screen.getByTestId("agent-seat-map");
    await expect.element(map.getByText("Front door", { exact: true })).toBeVisible();
    const seats = [...screen.container.querySelectorAll("[data-seat]")].map((element) =>
      element.getAttribute("data-seat"),
    );
    expect(seats).toEqual([
      "you",
      "front-door",
      "runner",
      "gate",
      "orchestrator",
      "worker",
      "helper",
      "board",
    ]);
    expect(screen.container.querySelectorAll("[data-seat][data-empty]")).toHaveLength(6);
    await expect.element(map.getByRole("button", { name: "Choose front door" })).toBeDisabled();
  });

  it("says when two chats are marked as the front door, and shows the one used last", async () => {
    const door = (id: string, updatedAt: string): SeatThread => ({
      environmentId: ENV_A,
      threadId: ThreadId.make(id),
      title: id,
      model: "Model",
      modelSlug: "model",
      effort: null,
      status: "done",
      parentThreadId: null,
      delegatedFrom: null,
      role: null,
      frontDoor: true,
      settled: false,
      job: { key: "project:app", label: "app" },
      createdAt: "2026-03-01T08:00:00.000Z",
      updatedAt,
    });
    const threads = [
      door("Older door", "2026-03-01T09:00:00.000Z"),
      door("Newer door", "2026-03-01T10:00:00.000Z"),
    ];
    await using screen = await render(
      <>
        <FrontDoorMenu threads={threads} />
        <AgentSeatMap threads={threads} />
      </>,
      { router: "/agents" },
    );
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent(
        "More than one chat is marked as the front door. The one used last is shown here.",
      );
    await expect
      .poll(() => screen.container.querySelector("[data-seat='front-door']")?.textContent)
      .toContain("Newer door");
    await userEvent.click(screen.getByRole("button", { name: "Change front door" }));
    await expect.element(page.getByRole("menuitem", { name: "Newer door Unmark" })).toBeVisible();
  });

  it("fits a phone: rooms open as a drawer and nothing scrolls sideways", async () => {
    await using screen = await renderChat({ width: 390, height: 844 });
    const openRooms = screen.getByRole("button", { name: "Open rooms" });
    await expect.element(openRooms).toBeVisible();
    await expect.element(openRooms).toHaveAttribute("aria-expanded", "false");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

    await userEvent.click(openRooms);
    await expect.element(openRooms).toHaveAttribute("aria-expanded", "true");
    const rooms = screen.getByRole("navigation", { name: "Agent rooms" });
    await expect.element(rooms.getByRole("button", { name: "Close rooms" })).toBeVisible();
    await userEvent.click(rooms.getByRole("button", { name: "web-app" }));
    await expect.element(openRooms).toHaveAttribute("aria-expanded", "false");
    await expect.element(heading()).toHaveTextContent("web-app");

    for (const tab of ["Visuals", "Org", "Chat"]) {
      await userEvent.click(screen.getByRole("button", { name: tab, exact: true }));
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    }
  });

  it("never approves blind: a request without its command opens the thread instead", async () => {
    const blind = message("m-blind", "docs-lead", ["live"], "", {
      kind: "approval-request",
      approvalAction: {
        environmentId: ENV_A,
        threadId: ThreadId.make("thread-docs-lead"),
        requestId: "",
        kind: "approval",
        summary: "Waiting for your approval",
      },
    });
    await using screen = await renderChat({
      snapshot: { ...SNAPSHOT, messages: [MESSAGES[0]!, blind] },
    });
    const stream = screen.getByRole("main", { name: "#live" });
    await expect.element(stream.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    await expect.element(stream.getByRole("button", { name: "Decline" })).not.toBeInTheDocument();
    await userEvent.click(stream.getByRole("button", { name: "Review & approve in thread" }));
    await expect.poll(() => screen.router?.state.location.pathname).toContain("thread-docs-lead");
    expect(actions.respondToApproval).not.toHaveBeenCalled();
  });

  it("refuses an ambiguous @handle and sends a picked one to exactly one agent", async () => {
    const twin = (id: string, host: string, environmentId: typeof ENV_A) =>
      member(id, "Builder", "helper", {
        key: `builder-${host}`,
        baseKey: "builder",
        hostLabel: host,
        environmentId,
      });
    const twins = [twin("builder-a", "laptop", ENV_A), twin("builder-b", "buildbox", ENV_B)];
    await using screen = await renderChat({
      snapshot: { ...SNAPSHOT, members: new Map(twins.map((entry) => [entry.id, entry])) },
    });
    const composer = screen.getByRole("combobox", { name: /Message #live/ });
    await userEvent.click(composer);
    await userEvent.keyboard("@builder ");
    await userEvent.keyboard("go{Enter}");
    const hint = screen.getByTestId("mention-ambiguity-hint");
    await expect.element(hint).toBeVisible();
    expect(hint.element().textContent).toContain("matches more than one agent");
    expect(hint.element().textContent).toContain("@builder");
    expect(actions.sendRoomMessage).not.toHaveBeenCalled();

    await userEvent.clear(composer);
    await userEvent.keyboard("@bui");
    const options = screen.getByRole("listbox", { name: "Agents to mention" });
    await userEvent.click(options.getByRole("option", { name: /buildbox/ }).first());
    await expect.element(composer).toHaveValue("@builder-buildbox ");
    await userEvent.keyboard("go{Enter}");
    await expect.poll(() => actions.sendRoomMessage.mock.calls.length).toBe(1);
    expect(actions.sendRoomMessage).toHaveBeenCalledWith(
      expect.objectContaining({ mentionMemberIds: ["builder-b"] }),
    );
  });

  it("shows a reply posted with a prefixed replyTo in its thread and counts it", async () => {
    const parentEntry = {
      id: "e-plan",
      ts: "2026-01-01T09:00:00.000Z",
      host: "laptop",
      mission: "release",
      from: "planner",
      authorKind: "agent" as const,
      kind: "status" as const,
      msg: "Release plan is ready.",
    };
    const projected = buildAgentChatSnapshot({
      shells: [],
      projects: [],
      environments: [],
      boardEntries: [
        parentEntry,
        {
          ...parentEntry,
          id: "e-reply",
          ts: "2026-01-01T09:05:00.000Z",
          from: "user",
          authorKind: "user",
          kind: "chat",
          msg: "Ship it after CI.",
          replyTo: "board:e-plan",
        },
      ],
      boardHandoffs: [],
      telemetryByHost: [],
      nowMs: Date.parse("2026-01-01T09:10:00.000Z"),
      boardConnected: true,
    });
    await using screen = await renderChat({ snapshot: projected });
    const stream = screen.getByRole("main", { name: "#live" });
    await expect.element(stream.getByText("Release plan is ready.")).toBeVisible();
    await expect.element(stream.getByText("Ship it after CI.")).not.toBeInTheDocument();
    await userEvent.click(stream.getByRole("button", { name: /1 reply/ }));
    const thread = page.getByTestId("agent-chat-thread-drawer");
    await expect.element(thread.getByText("Ship it after CI.")).toBeVisible();
    await expect.element(thread.getByText("1 reply")).toBeVisible();

    await userEvent.fill(thread.getByRole("textbox", { name: "Reply in thread" }), "Agreed");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => actions.postBoardAction.mock.calls.length).toBe(1);
    expect(actions.postBoardAction).toHaveBeenCalledWith(
      expect.objectContaining({ replyTo: "e-plan", msg: "Agreed" }),
    );
  });

  it("loads an external image only after a click, without a referrer", async () => {
    const external = "https://images.invalid/settings.png";
    const shots = [
      message("m-external", "builder", ["live"], "Remote screenshot.", {
        media: { kind: "image", title: "Remote shot", url: external },
      }),
      message("m-svg", "builder", ["live"], "Vector screenshot.", {
        media: { kind: "image", title: "Vector shot", url: "data:image/svg+xml;base64,PHN2Zy8+" },
      }),
    ];
    await using screen = await renderChat({ snapshot: { ...SNAPSHOT, messages: shots } });
    const stream = screen.getByRole("main", { name: "#live" });
    const sources = () =>
      [...screen.container.querySelectorAll("img")].map((img) => img.getAttribute("src"));
    await expect.element(stream.getByText("images.invalid")).toBeVisible();
    expect(sources()).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Visuals", exact: true }));
    const gallery = screen.getByRole("list", { name: "Visual proof" });
    await expect.element(gallery.getByText("images.invalid")).toBeVisible();
    expect(sources()).toEqual([]);
    await userEvent.click(gallery.getByRole("button", { name: "Open proof: Remote shot" }));
    const lightbox = page.getByTestId("proof-lightbox");
    await userEvent.click(lightbox.getByRole("button", { name: "Load external image" }));
    const image = lightbox.getByRole("img", { name: "Remote shot" });
    await expect.element(image).toHaveAttribute("src", external);
    await expect.element(image).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(sources().filter((src) => src?.startsWith("data:image/svg"))).toEqual([]);
  });

  it("names a blind contractor once and reads a short room from the top", async () => {
    const verdict = message("m-verdict", "auditor", ["live", "project:web-app"], "Round 1 PASS.", {
      senderRoleLabel: "Contractor · Blind",
    });
    await using screen = await renderChat({
      snapshot: { ...SNAPSHOT, messages: [verdict] },
    });
    const stream = screen.getByRole("main", { name: "#live" });
    await expect.element(stream.getByText("Contractor · Blind", { exact: true })).toBeVisible();
    await expect.element(stream.getByText(/Blind · Blind/)).not.toBeInTheDocument();

    const log = stream.getByRole("log").element().getBoundingClientRect();
    const body = stream.getByTestId("agent-chat-stream-body").element().getBoundingClientRect();
    expect(body.top - log.top).toBeLessThan(80);
    expect(log.bottom - body.bottom).toBeGreaterThan(200);
  });

  it("lists only the models of the agent's own provider", async () => {
    providersRef.current = new Map([
      [
        ENV_B,
        [
          {
            instanceId: "primary-main",
            driver: "custom",
            models: [{ slug: "alpha-1", name: "Alpha One", isCustom: false }],
          },
          {
            instanceId: "secondary-main",
            driver: "custom",
            models: [{ slug: "beta-2", name: "Beta Two", isCustom: false }],
          },
        ],
      ],
    ]);
    try {
      await using screen = await renderChat();
      await userEvent.click(
        screen
          .getByRole("main", { name: "#live" })
          .getByRole("button", { name: "Open profile of Builder One" })
          .first(),
      );
      await userEvent.click(drawer().getByRole("button", { name: /^Model:/ }));
      const menu = page.getByRole("menu", { name: "Switch model" });
      await expect.element(menu.getByRole("menuitemradio", { name: "Alpha One" })).toBeVisible();
      await expect
        .element(menu.getByRole("menuitemradio", { name: "Beta Two" }))
        .not.toBeInTheDocument();
    } finally {
      providersRef.current = new Map();
    }
  });
  it("scrolls a long model list instead of clipping it", async () => {
    providersRef.current = new Map([
      [
        ENV_B,
        [
          {
            instanceId: "primary-main",
            driver: "custom",
            models: Array.from({ length: 30 }, (_, index) => ({
              slug: `model-${index}`,
              name: `Model ${index}`,
              isCustom: false,
            })),
          },
        ],
      ],
    ]);
    try {
      await using screen = await renderChat();
      await userEvent.click(
        screen
          .getByRole("main", { name: "#live" })
          .getByRole("button", { name: "Open profile of Builder One" })
          .first(),
      );
      await userEvent.click(drawer().getByRole("button", { name: /^Model:/ }));
      const menu = page.getByRole("menu", { name: "Switch model" });
      await expect.element(menu.getByRole("menuitemradio", { name: "Model 0" })).toBeVisible();
      const element = menu.element() as HTMLElement;
      expect(getComputedStyle(element).overflowY).toBe("auto");
      expect(element.scrollHeight).toBeGreaterThan(element.clientHeight);
      const last = menu.getByRole("menuitemradio", { name: "Model 29" });
      (last.element() as HTMLElement).scrollIntoView();
      await expect.element(last).toBeVisible();
      expect(element.scrollTop).toBeGreaterThan(0);
    } finally {
      providersRef.current = new Map();
    }
  });
});
