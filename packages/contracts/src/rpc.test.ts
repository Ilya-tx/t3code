import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

describe("WebSocket RPC contracts", () => {
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });

  it("registers phase2.control.listReviewEdges with orchestration read scope and minimal review edge schema", () => {
    const rpc = WsRpcGroup.requests.get(WS_METHODS.phase2ControlListReviewEdges);
    if (rpc === undefined) throw new Error("phase2.control.listReviewEdges is not registered");

    expect(WS_METHODS.phase2ControlListReviewEdges).toBe("phase2.control.listReviewEdges");
    expect(
      clientRpcRequiredScopes(WS_METHODS.phase2ControlListReviewEdges, {
        threadId: "thread-parent-1",
      }),
    ).toEqual([AuthOrchestrationReadScope]);

    const decodePayload = Schema.decodeUnknownExit(rpc.payloadSchema);
    expect(Exit.isSuccess(decodePayload({ threadId: "thread-parent-1" }))).toBe(true);
    expect(Exit.isFailure(decodePayload({ threadId: "   " }))).toBe(true);
    expect(Exit.isFailure(decodePayload({}))).toBe(true);

    const decodeSuccess = Schema.decodeUnknownExit(rpc.successSchema);
    for (const state of ["UNKNOWN", "RECONCILE", "NEEDS_HUMAN_RECONCILE"] as const) {
      expect(
        Exit.isSuccess(
          decodeSuccess({
            edges: [
              {
                edgeId: "edge:parent:child",
                childThreadId: "thread-child-1",
                expectedLeaseGeneration: 2,
                state,
              },
            ],
          }),
        ),
      ).toBe(true);
    }
    for (const state of ["ACTIVE", "ADOPTED", "RETRY_FENCED", "COMPLETED", "CANCELLED"] as const) {
      expect(
        Exit.isFailure(
          decodeSuccess({
            edges: [
              {
                edgeId: "edge:parent:child",
                childThreadId: "thread-child-1",
                expectedLeaseGeneration: 2,
                state,
              },
            ],
          }),
        ),
      ).toBe(true);
    }
    expect(
      Exit.isFailure(
        decodeSuccess({
          edges: [
            {
              edgeId: "edge:parent:child",
              childThreadId: "thread-child-1",
              expectedLeaseGeneration: -1,
              state: "UNKNOWN",
            },
          ],
        }),
      ),
    ).toBe(true);
  });

  it("requires both provider management and orchestration operate for human account failover switches", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.phase2FailoverSwitchHumanAccount, undefined)).toEqual(
      [AuthProvidersManageScope, AuthOrchestrationOperateScope],
    );
    expect(
      clientRpcRequiredScopes(WS_METHODS.phase2FailoverSwitchHumanAccount, {
        threadId: "thread-1",
        providerDriver: "claudeAgent",
        targetHandleId: "acct-1",
        activeRunId: null,
      }),
    ).toEqual([AuthProvidersManageScope, AuthOrchestrationOperateScope]);

    expect(clientRpcRequiredScopes(WS_METHODS.phase2FailoverGetStatus, undefined)).toEqual([
      AuthOrchestrationReadScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.phase2AutomationIngestEvent, undefined)).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.phase2AutomationWriteJobMemory, undefined)).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.phase2AutomationDisable, undefined)).toEqual([
      AuthOrchestrationOperateScope,
    ]);
  });

  it("registers phase2.automation.readJobMemory with operate scope and optional metadataOnly flag", () => {
    const rpc = WsRpcGroup.requests.get(WS_METHODS.phase2AutomationReadJobMemory);
    if (rpc === undefined) throw new Error("phase2.automation.readJobMemory is not registered");

    for (const payload of [
      undefined,
      { taskId: "task-1" },
      { taskId: "task-1", metadataOnly: false },
      { taskId: "task-1", metadataOnly: true },
    ]) {
      expect(clientRpcRequiredScopes(WS_METHODS.phase2AutomationReadJobMemory, payload)).toEqual([
        AuthOrchestrationOperateScope,
      ]);
    }

    const decodePayload = Schema.decodeUnknownExit(rpc.payloadSchema);
    const plain = decodePayload({ taskId: "task-1" });
    expect(Exit.isSuccess(plain) ? plain.value : null).toEqual({ taskId: "task-1" });
    const metaTrue = decodePayload({ taskId: "task-1", metadataOnly: true });
    expect(Exit.isSuccess(metaTrue) ? metaTrue.value : null).toEqual({
      taskId: "task-1",
      metadataOnly: true,
    });
    const metaFalse = decodePayload({ taskId: "task-1", metadataOnly: false });
    expect(Exit.isSuccess(metaFalse) ? metaFalse.value : null).toEqual({
      taskId: "task-1",
      metadataOnly: false,
    });
    expect(Exit.isFailure(decodePayload({ taskId: "task-1", metadataOnly: "yes" }))).toBe(true);
  });
});
