import "~/index.css";

import * as Atom from "effect/reactivity/Atom";
import { environmentThreadDetails } from "~/state/threads";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { selectActiveRightPanel, useRightPanelStore } from "~/rightPanelStore";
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
    branch: "feature/notes",
    worktreePath: "/work/notes",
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

const seatThreadsRef = vi.hoisted(() => ({ current: [] as ReadonlyArray<SeatThread> }));
vi.mock("~/state/agentSeats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/agentSeats")>()),
  useSeatThreads: () => seatThreadsRef.current,
}));
vi.mock("~/state/agentChat", () => ({
  useAgentChatSnapshot: () => snapshotRef.current,
  useAgentChatActions: (): AgentChatActions => actions,
  useAgentChatBadges: () => ({ runningCount: 0, needsYouCount: 0 }),
}));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironments: () => ({ environments: [] }),
  usePrimaryEnvironmentId: () => ENV_A,
  useConnectedEnvironmentIds: () => [ENV_A, ENV_B],
  useEnvironmentProviders: () => providersRef.current,
  useEnvironmentMachines: () => new Map(),
}));

vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([ENV_A, ENV_B]),
}));

async function renderChat({
  width = 1280,
  initialWorkers = false,
  height = 900,
  snapshot = SNAPSHOT,
}: {
  initialWorkers?: boolean;
  width?: number;
  height?: number;
  snapshot?: AgentChatSnapshot;
} = {}) {
  await page.viewport(width, height);
  snapshotRef.current = snapshot;
  for (const action of Object.values(actions)) action.mockClear();
  return render(
    <SidebarProvider>
      <AgentChatPage initialWorkers={initialWorkers} />
    </SidebarProvider>,
    { router: "/agents" },
  );
}

const heading = () => page.getByRole("heading", { level: 1 });
const drawer = () => page.getByTestId("agent-chat-profile-drawer");

async function chooseView(view: string) {
  await userEvent.click(page.getByRole("button", { name: "Agent view", exact: true }));
  await userEvent.click(page.getByRole("menuitem", { name: view, exact: true }));
}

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
    using pending = vi.spyOn(environmentThreadDetails, "pendingRequestsAtom").mockReturnValue(
      Atom.make({
        approvals: [
          {
            requestId: RuntimeRequestId.make("approval-1"),
            createdAt: "2026-01-01T00:00:00Z",
            detail: "pnpm release --tag 1.2.0",
            requestKind: "command" as const,
            responseCapability: "live" as const,
          },
        ],
        userInputs: [],
      }),
    );
    using _status = vi
      .spyOn(environmentThreadDetails, "statusAtom")
      .mockReturnValue(Atom.make("live" as const));
    await using screen = await renderChat();
    const stream = screen.getByRole("main", { name: "#live" });
    expect(pending).not.toHaveBeenCalled();
    await userEvent.click(stream.getByRole("button", { name: "Review request" }));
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

    pending.mockReturnValue(Atom.make({ approvals: [], userInputs: [] }));
    await userEvent.click(
      stream.getByRole("button", { name: "Open profile of Docs Lead" }).first(),
    );
    await expect.element(drawer()).toBeVisible();
    // The member knows an approval waits but not its command: no blind one-click approve.
    await expect
      .element(drawer().getByRole("button", { name: "Review & approve in thread" }))
      .toBeVisible();
    await expect.element(drawer().getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(drawer().getByRole("textbox", { name: "Steer Docs Lead" }).query()).toBeNull();
    await userEvent.click(drawer().getByRole("button", { name: "Worker actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Send a message" }));
    await userEvent.fill(drawer().getByRole("textbox", { name: "Steer Docs Lead" }), "Wait for CI");
    await userEvent.click(drawer().getByRole("button", { name: "Send", exact: true }));
    await expect.poll(() => actions.steerAgent.mock.calls.length).toBe(1);
    expect(actions.steerAgent).toHaveBeenCalledWith(byId.get("docs-lead"), "Wait for CI", "steer");
  });

  it("asks once per option and sends distinct answers from a phone", async () => {
    const worker = { ...byId.get("builder")!, pendingUserInputId: "brief", needsAttention: true };
    const requestId = RuntimeRequestId.make("brief");
    using _pending = vi.spyOn(environmentThreadDetails, "pendingRequestsAtom").mockReturnValue(
      Atom.make({
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-01-01T00:00:00Z",
            responseCapability: "live" as const,
            dismissible: false,
            questions: [
              {
                id: "title",
                header: "Title",
                question: "Which title?",
                options: [],
                multiSelect: false,
              },
              {
                id: "review",
                header: "Review",
                question: "Which parts?",
                multiSelect: true,
                allowCustomAnswer: false,
                required: true,
                options: [
                  { label: "Copy", value: "copy", description: "Copy" },
                  { label: "Style", value: "style", description: "Check formatting" },
                ],
              },
            ],
          },
        ],
      }),
    );
    using _status = vi
      .spyOn(environmentThreadDetails, "statusAtom")
      .mockReturnValue(Atom.make("live" as const));
    await using screen = await renderChat({
      width: 390,
      height: 844,
      initialWorkers: true,
      snapshot: { ...SNAPSHOT, members: new Map([[worker.id, worker]]) },
    });
    const send = screen.getByRole("button", { name: "Send answers" });
    expect(screen.getByRole("textbox", { name: "Steer Builder One" }).query()).toBeNull();
    await expect.element(send).toBeDisabled();
    await userEvent.fill(screen.getByRole("textbox", { name: "Which title?" }), "First draft");
    await userEvent.click(screen.getByRole("button", { name: /Copy/ }));
    await userEvent.click(screen.getByRole("button", { name: /Style/ }));
    await expect.element(screen.getByText("Check formatting")).toBeVisible();
    expect(screen.getByText("Copy", { exact: true }).all()).toHaveLength(1);
    await chooseView("Seats");
    await chooseView("Workers");
    expect(
      (screen.getByRole("textbox", { name: "Which title?" }).element() as HTMLTextAreaElement)
        .value,
    ).toBe("First draft");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    await userEvent.click(send);
    expect(actions.respondToUserInput).toHaveBeenCalledWith({
      environmentId: ENV_B,
      threadId: worker.threadId,
      requestId,
      answers: { title: "First draft", review: ["copy", "style"] },
    });
  });

  it("focuses a single worker without duplicating the roster, chat tools, or management buttons", async () => {
    const single = byId.get("builder")!;
    await using screen = await renderChat({
      snapshot: { ...SNAPSHOT, members: new Map([[single.id, single]]) },
      initialWorkers: true,
    });
    await expect.element(drawer().getByText("Builder One", { exact: true })).toBeVisible();
    expect(screen.getByRole("navigation", { name: "Agent rooms" }).query()).toBeNull();
    expect(screen.getByRole("list", { name: "Workers" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Search messages" }).query()).toBeNull();
    expect(drawer().getByRole("button", { name: "Stop session" }).query()).toBeNull();
    await userEvent.click(drawer().getByRole("button", { name: "Worker actions" }));
    await expect.element(page.getByRole("menuitem", { name: "Stop session" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(drawer()).toBeVisible();
  });

  it("keeps software keyboard Enter as a newline and sends once on physical Enter", async () => {
    const media = window.matchMedia.bind(window);
    using _touch = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) => media(query === "(pointer: coarse)" ? "all" : query));
    const worker = byId.get("builder")!;
    await using screen = await renderChat({
      initialWorkers: true,
      snapshot: { ...SNAPSHOT, members: new Map([[worker.id, worker]]) },
    });
    const message = screen.getByRole("textbox", { name: "Steer Builder One" });
    await userEvent.fill(message, "First line");
    const mobileEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "",
      bubbles: true,
      cancelable: true,
    });
    message.element().dispatchEvent(mobileEnter);
    expect(mobileEnter.defaultPrevented).toBe(false);
    expect(actions.steerAgent).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => actions.steerAgent.mock.calls.length).toBe(1);
  });

  it("keeps the focused worker and draft as a second worker arrives", async () => {
    const worker = byId.get("builder")!;
    await using screen = await renderChat({
      initialWorkers: true,
      snapshot: { ...SNAPSHOT, members: new Map([[worker.id, worker]]) },
    });
    const message = screen.getByRole("textbox", { name: "Steer Builder One" });
    await userEvent.fill(message, "Check the last section");
    snapshotRef.current = SNAPSHOT;
    await screen.rerender(
      <SidebarProvider>
        <AgentChatPage initialWorkers={false} />
      </SidebarProvider>,
    );
    expect(message.query()).not.toBeNull();
    await expect.element(message).toHaveValue("Check the last section");
    await userEvent.click(drawer().getByRole("button", { name: "Back to workers" }));
    await expect.element(screen.getByRole("button", { name: /^Builder One/ })).toBeVisible();
    expect(actions.steerAgent).not.toHaveBeenCalled();
  });

  it("keeps an unsent message on Back, isolates it from peers, and clears it on send", async () => {
    await using screen = await renderChat({ initialWorkers: true });
    const builder = screen.getByRole("button", { name: /^Builder One/ });
    const back = screen.getByRole("button", { name: "Back to workers" });
    const editor = screen.getByRole("textbox", { name: "Steer Builder One" });
    await userEvent.click(builder);
    await userEvent.fill(editor, "Draft for the builder");
    await userEvent.keyboard("{Escape}");
    expect(editor.query()).not.toBeNull();
    await userEvent.click(back);
    await userEvent.click(screen.getByRole("button", { name: /^Solo Fixer/ }));
    await expect.element(screen.getByRole("textbox", { name: "Steer Solo Fixer" })).toHaveValue("");
    await userEvent.click(back);
    await userEvent.click(builder);
    await expect.element(editor).toHaveValue("Draft for the builder");
    await userEvent.click(drawer().getByRole("button", { name: "Send", exact: true }));
    await expect.element(editor).toHaveValue("");
    expect(actions.steerAgent).toHaveBeenCalledTimes(1);
  });

  it("inserts a private preset without sending or overwriting the draft", async () => {
    const worker = {
      ...byId.get("builder")!,
      projectId: ProjectId.make("presets-demo"),
      status: "done" as const,
    };
    await using screen = await renderChat({
      initialWorkers: true,
      snapshot: { ...SNAPSHOT, members: new Map([[worker.id, worker]]) },
    });
    expect(screen.getByRole("button", { name: "Delivery mode" }).query()).toBeNull();
    const editor = screen.getByRole("textbox", { name: "Steer Builder One" });
    await userEvent.fill(editor, "Read the release notes.");
    await userEvent.click(screen.getByRole("button", { name: "Presets" }));
    await userEvent.click(page.getByRole("button", { name: "New preset" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Preset name" }), "Review");
    await userEvent.fill(page.getByRole("textbox", { name: "Instructions" }), "Check dates.");
    await userEvent.fill(page.getByRole("textbox", { name: /Project notes/ }), "Keep this local");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await userEvent.click(page.getByRole("button", { name: "Insert in draft" }));
    await expect.element(editor).toHaveValue("Read the release notes.\n\nCheck dates.");
    expect(actions.steerAgent).not.toHaveBeenCalled();
  });

  it("opens the worker’s Git changes on its own machine and thread", async () => {
    await using screen = await renderChat();
    await userEvent.click(
      screen.getByRole("button", { name: "Open profile of Builder One" }).first(),
    );
    await userEvent.click(drawer().getByRole("button", { name: "Worker actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "View changes" }));
    const ref = { environmentId: ENV_B, threadId: ThreadId.make("thread-builder") };
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toContain("thread-builder"),
    );
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, ref)).toBe("diff");
    expect(
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, {
        ...ref,
        environmentId: ENV_A,
      }),
    ).not.toBe("diff");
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
    await chooseView("Visuals");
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
    await chooseView("Visuals");
    await expect.element(screen.getByTestId("visual-proof-empty")).toBeVisible();
  });

  it.each([1280, 390])("draws every seat of an empty org at %i px", async (width) => {
    await using screen = await renderChat({ width });
    await chooseView("Seats");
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

  it("opens a seated member's profile in place and a stranger's thread directly", async () => {
    const seat = (threadId: string, title: string): SeatThread => ({
      environmentId: ENV_A,
      threadId: ThreadId.make(threadId),
      title,
      model: "Model",
      modelSlug: "model",
      effort: null,
      status: "running",
      parentThreadId: null,
      delegatedFrom: null,
      role: null,
      frontDoor: threadId === "thread-docs-lead",
      settled: false,
      job: { key: "project:app", label: "app" },
      createdAt: "2026-03-01T08:00:00.000Z",
      updatedAt: "2026-03-01T09:00:00.000Z",
    });
    seatThreadsRef.current = [
      seat("thread-docs-lead", "Docs lead thread"),
      seat("thread-stranger", "Stranger thread"),
    ];
    try {
      await using screen = await renderChat();
      await chooseView("Seats");
      const map = screen.getByTestId("agent-seat-map");
      await userEvent.click(map.getByRole("button", { name: /Docs lead thread/ }));
      await expect.element(drawer()).toBeVisible();
      await expect.element(drawer().getByText("Docs Lead")).toBeVisible();
      expect(screen.router?.state.location.pathname).toBe("/agents");

      await userEvent.keyboard("{Escape}");
      await userEvent.click(map.getByRole("button", { name: /Stranger thread/ }));
      await expect.poll(() => screen.router?.state.location.pathname).toContain("thread-stranger");
    } finally {
      seatThreadsRef.current = [];
    }
  });

  it("lists workers actionable first, filters them, and opens a profile from the list", async () => {
    const unlinked = member("board-ghost", "Board Ghost", "helper", {
      environmentId: undefined,
      threadId: undefined,
    });
    const failing = member("crashed", "Crashed Worker", "helper", {
      status: "failed",
      needsAttention: true,
      latestError: "Out of memory",
    });
    const members = new Map(
      [...MEMBERS, unlinked, failing].map((entry) => [entry.id, entry] as const),
    );
    await using screen = await renderChat({ snapshot: { ...SNAPSHOT, members } });
    await chooseView("Workers");
    const roster = screen.getByRole("main", { name: "Workers" });
    await expect.element(roster).toBeVisible();
    const names = () =>
      [...roster.element().querySelectorAll("[data-worker]")].map((row) =>
        row.getAttribute("data-worker"),
      );
    expect(names().slice(0, 2)).toEqual(["docs-lead", "crashed"]);
    await expect
      .element(roster.getByRole("list", { name: "Failed" }).getByText("Crashed Worker"))
      .toBeVisible();
    expect(
      roster.getByRole("list", { name: "Failed" }).getByText("Board Ghost").query(),
    ).toBeNull();
    await expect
      .element(
        screen.getByRole("list", { name: "Not linked to a thread" }).getByText("Board Ghost"),
      )
      .toBeVisible();

    await userEvent.fill(screen.getByRole("searchbox", { name: "Search workers" }), "buildbox");
    await expect.poll(names).toEqual(["builder"]);
    await userEvent.fill(screen.getByRole("searchbox", { name: "Search workers" }), "nobody");
    await expect.element(screen.getByText("No workers match")).toBeVisible();

    await userEvent.fill(screen.getByRole("searchbox", { name: "Search workers" }), "needs you");
    await expect.poll(names).toEqual(["docs-lead"]);
    await userEvent.click(roster.getByRole("button", { name: /^Docs Lead/ }));
    await expect.element(drawer()).toBeVisible();
    await expect.element(drawer().getByText("Docs Lead")).toBeVisible();
  });

  it("keeps a long roster short, opens a match on Enter, and fits a phone", async () => {
    const idle = Array.from({ length: 150 }, (_, index) =>
      member(`idle-${index}`, `Idle ${String(index).padStart(3, "0")}`, "helper", {
        status: "done",
        threadId: ThreadId.make(`thread-idle-${index}`),
      }),
    );
    const members = new Map([...MEMBERS, ...idle].map((entry) => [entry.id, entry] as const));
    await using screen = await renderChat({
      width: 390,
      height: 844,
      snapshot: { ...SNAPSHOT, members },
    });
    await chooseView("Workers");
    const roster = screen.getByRole("main", { name: "Workers" });
    await expect.element(roster).toBeVisible();
    const rows = () => roster.element().querySelectorAll("[data-worker]").length;
    expect(rows()).toBe(60);
    expect(roster.element().querySelector("[data-worker]")?.getAttribute("data-worker")).toBe(
      "docs-lead",
    );
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    await userEvent.click(screen.getByRole("button", { name: "Show 60 more" }));
    await expect.poll(rows).toBe(120);

    await userEvent.click(screen.getByRole("searchbox", { name: "Search workers" }));
    await userEvent.keyboard("idle 14");
    await expect.poll(rows).toBe(10);
    await userEvent.keyboard("{Enter}");
    await expect.element(drawer().getByText("Idle 140")).toBeVisible();
    await userEvent.click(drawer().getByRole("button", { name: "Back to workers" }));
    await expect
      .element(screen.getByRole("searchbox", { name: "Search workers" }))
      .toHaveValue("idle 14");
    expect(rows()).toBe(10);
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

    for (const tab of ["Visuals", "Seats", "Map", "Workers", "Chat"]) {
      await chooseView(tab);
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
      environmentId: ENV_B,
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
      expect.objectContaining({ environmentId: ENV_B, replyTo: "e-plan", msg: "Agreed" }),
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

    await chooseView("Visuals");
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
      expect(
        drawer()
          .getByRole("button", { name: /^Model:/ })
          .query(),
      ).toBeNull();
      await userEvent.click(drawer().getByRole("button", { name: "Worker actions" }));
      await userEvent.click(page.getByRole("menuitem", { name: /^Model:/ }));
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
            models: Array.from({ length: 80 }, (_, index) => ({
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
      expect(
        drawer()
          .getByRole("button", { name: /^Model:/ })
          .query(),
      ).toBeNull();
      await userEvent.click(drawer().getByRole("button", { name: "Worker actions" }));
      await userEvent.click(page.getByRole("menuitem", { name: /^Model:/ }));
      const menu = page.getByRole("menu", { name: "Switch model" });
      await expect.element(menu.getByRole("menuitemradio", { name: "Model 0" })).toBeVisible();
      const element = menu.element().firstElementChild as HTMLElement;
      expect(getComputedStyle(element).overflowY).toBe("auto");
      expect(element.scrollHeight).toBeGreaterThan(element.clientHeight);
      const last = menu.getByRole("menuitemradio", { name: "Model 79" });
      (last.element() as HTMLElement).scrollIntoView();
      await expect.element(last).toBeVisible();
      expect(element.scrollTop).toBeGreaterThan(0);
    } finally {
      providersRef.current = new Map();
    }
  });
});
