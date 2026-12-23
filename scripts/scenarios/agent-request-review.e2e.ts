import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect } from "e2e";

import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, makeState, test, WEB } from "./t3.ts";

const uuid = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

for (const model of ["approval", "question"] as const) {
  test(
    model === "approval"
      ? "A worker command can be reviewed without opening another thread"
      : "A worker can ask a question in place",
    WEB,
    async ({ t3, app, screen }) => {
      const project = await t3.project("garden", { "notes.md": "Trail notes\n" });
      const threadId = await runPromise(
        Effect.flatMap(rpcClient(T3_HOME, app.baseUrl ?? ""), (client) =>
          Effect.gen(function* () {
            yield* client.subscribeServerConfig({}).pipe(
              Stream.filter((event) =>
                (event.type === "snapshot"
                  ? event.config.providers
                  : event.type === "providerStatuses"
                    ? event.payload.providers
                    : []
                ).some(
                  (provider) =>
                    provider.instanceId === "devReplay" &&
                    provider.models.some((option) => option.slug === model),
                ),
              ),
              Stream.runHead,
              Effect.timeout("30 seconds"),
            );
            const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
            const projectId = projects.find((entry) => entry.workspaceRoot === project)?.id;
            if (!projectId) throw new Error("The scenario project was not found.");
            const id = ThreadId.make(yield* uuid);
            yield* client["orchestration.dispatchCommand"]({
              type: "thread.create",
              commandId: CommandId.make(yield* uuid),
              threadId: id,
              projectId,
              title: "Review the draft",
              createdBy: "user",
              creationSource: "web",
              modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model },
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            return id;
          }),
        ).pipe(Effect.scoped, Effect.provide(NodeCrypto.layerSecureRandom)),
      );
      await runPromise(makeState(T3_HOME).cli(["thread", "send", threadId, "Review", "--json"]));
      await t3.open("/agents?view=workers");
      await expect(screen.getByRole("button", "Open thread")).toBeVisible();
      await expect(screen.getByRole("button", "Stop session")).toBeHidden();
      if (model === "approval") {
        await expect(screen.getByRole("button", "Decline")).toBeVisible();
        await app.screenshot(model);
        await screen.getByRole("button", "Decline").first().tap();
        await expect(screen.getByRole("button", "Decline")).toBeHidden();
      } else {
        await expect(screen.getByRole("button", "Strict schemas", { exact: false })).toBeVisible();
        await app.screenshot(model);
        await screen.getByRole("button", "Strict schemas", { exact: false }).tap();
        await screen.getByRole("button", "Send answer").tap();
        await expect(screen.getByRole("button", "Send answer")).toBeHidden();
      }
      await app.screenshot("answered");
    },
  );
}
