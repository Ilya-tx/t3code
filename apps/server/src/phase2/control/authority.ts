import {
  AuthorityDeniedError,
  EffectiveAuthority,
  LeaseGeneration,
  type OwnerOnlyAction,
  type ParentEdgeState,
  type SecretRef,
  type ThreadId,
} from "@t3tools/contracts";

const ALL_OWNER_ONLY_ACTIONS: ReadonlyArray<OwnerOnlyAction> = [
  "live_deploy_restart",
  "git_push_pr",
  "external_send",
  "destructive_host_db",
  "secrets_access",
  "unauthorized_gpt_astra_spawn",
];

const ACTIVE_APPROVAL_EDGE_STATES = new Set<ParentEdgeState>(["ACTIVE", "ADOPTED", "RETRY_FENCED"]);

const SECRET_REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;

const OWNER_ONLY_PATTERNS: ReadonlyArray<readonly [OwnerOnlyAction, RegExp]> = [
  [
    "live_deploy_restart",
    /(?:^|[^a-z0-9])live_deploy_restart(?:$|[^a-z0-9])|\blive[-_\s]+deploy\b|t3code\.service/i,
  ],
  [
    "git_push_pr",
    /(?:^|[^a-z0-9])git_push_pr(?:$|[^a-z0-9])|\bgit[-_\s]+push\b|\bgh[-_\s]+pr\b|\bpr[-_\s]+create\b/i,
  ],
  ["external_send", /(?:^|[^a-z0-9])external_send(?:$|[^a-z0-9])/i],
  [
    "destructive_host_db",
    /(?:^|[^a-z0-9])destructive_host_db(?:$|[^a-z0-9])|\.t3[\\/]userdata\b|\bpacman\b|\bluks(?:open|format|close|dump|header)?\b|\bcryptsetup\b/i,
  ],
  ["secrets_access", /(?:^|[^a-z0-9])secrets_access(?:$|[^a-z0-9])/i],
  [
    "unauthorized_gpt_astra_spawn",
    /(?:^|[^a-z0-9])unauthorized_gpt_astra_spawn(?:$|[^a-z0-9])|(?:^|[^a-z0-9])gpt-|(?:^|[^a-z0-9])astra(?:$|[^a-z0-9])/i,
  ],
];

const UNATTENDED_ALLOWED_CHILD_CEILINGS = new Set<string>([
  "auto-accept-edits",
  "auto",
  "full-access",
]);

export const hasPathTraversalSegment = (rawPath: string): boolean =>
  rawPath.split(/[\\/]/).some((segment) => segment === "..");

export const normalizeScopePath = (rawPath: string): string => {
  const trimmed = rawPath.trim();
  const isAbsolute = trimmed.startsWith("/");
  const segments: Array<string> = [];
  for (const part of trimmed.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments.at(-1) !== "..") {
        segments.pop();
      } else if (!isAbsolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(part);
  }
  if (isAbsolute) {
    return segments.length === 0 ? "/" : `/${segments.join("/")}`;
  }
  return segments.join("/");
};

export const isScopeWithin = (candidate: string, parent: string): boolean => {
  if (parent === "/") return candidate.startsWith("/");
  return candidate === parent || candidate.startsWith(`${parent}/`);
};

export const findOwnerOnlyAction = (
  values: ReadonlyArray<string | undefined>,
): OwnerOnlyAction | undefined => {
  for (const value of values) {
    if (value === undefined) continue;
    for (const [action, pattern] of OWNER_ONLY_PATTERNS) {
      if (pattern.test(value)) return action;
    }
  }
  return undefined;
};

export const areSecretRefsValid = (secretRefs: ReadonlyArray<SecretRef>): boolean =>
  secretRefs.length > 0 && secretRefs.every((ref) => SECRET_REF_PATTERN.test(ref));

const intersectGrantsWithLease = (
  grants: ReadonlyArray<string>,
  worktreeLease: string | null,
): ReadonlyArray<string> => {
  if (worktreeLease === null) return [];
  const normalizedLease = normalizeScopePath(worktreeLease);
  if (normalizedLease.length === 0) return [];
  const result: Array<string> = [];
  const seen = new Set<string>();
  for (const grant of grants) {
    if (findOwnerOnlyAction([grant]) !== undefined) continue;
    const normalizedGrant = normalizeScopePath(grant);
    if (normalizedGrant.length === 0) continue;
    let intersected: string | undefined;
    if (isScopeWithin(normalizedGrant, normalizedLease)) {
      intersected = normalizedGrant;
    } else if (isScopeWithin(normalizedLease, normalizedGrant)) {
      intersected = normalizedLease;
    }
    if (intersected !== undefined && !seen.has(intersected)) {
      seen.add(intersected);
      result.push(intersected);
    }
  }
  return result;
};

export const computeEffectiveAuthority = (
  stored: EffectiveAuthority,
  leaseGeneration: number,
): EffectiveAuthority => {
  const worktreeLease =
    stored.worktreeLease === null ? null : normalizeScopePath(stored.worktreeLease);
  return {
    explicitWorkspaceGrants: intersectGrantsWithLease(
      stored.explicitWorkspaceGrants,
      worktreeLease,
    ),
    activeGuardPolicy: stored.activeGuardPolicy,
    childCeiling: stored.childCeiling,
    worktreeLease,
    leaseGeneration: LeaseGeneration.make(leaseGeneration),
    fullAccessNeverGrantsApproval: true,
    deniedOwnerOnlyActions: [...ALL_OWNER_ONLY_ACTIONS],
  };
};

const isEdgeStateActive = (state: ParentEdgeState): boolean =>
  ACTIVE_APPROVAL_EDGE_STATES.has(state);

export const assertCanExerciseAuthority = (input: {
  readonly action: string;
  readonly threadId: ThreadId;
  readonly edgeState: ParentEdgeState;
  readonly authority: EffectiveAuthority;
}): AuthorityDeniedError | undefined => {
  if (!isEdgeStateActive(input.edgeState)) {
    return new AuthorityDeniedError({
      action: input.action,
      reason: `Parent edge state ${input.edgeState} cannot exercise approval or secret authority.`,
      threadId: input.threadId,
    });
  }
  if (input.authority.activeGuardPolicy !== "allow") {
    return new AuthorityDeniedError({
      action: input.action,
      reason: `Guard policy ${input.authority.activeGuardPolicy} blocks unattended approval.`,
      threadId: input.threadId,
    });
  }
  if (!UNATTENDED_ALLOWED_CHILD_CEILINGS.has(input.authority.childCeiling)) {
    return new AuthorityDeniedError({
      action: input.action,
      reason: `Child ceiling ${input.authority.childCeiling} prohibits unattended approval.`,
      threadId: input.threadId,
    });
  }
  if (input.authority.worktreeLease === null) {
    return new AuthorityDeniedError({
      action: input.action,
      reason: "Worktree lease is required for scoped authority.",
      threadId: input.threadId,
    });
  }
  if (input.authority.explicitWorkspaceGrants.length === 0) {
    return new AuthorityDeniedError({
      action: input.action,
      reason: "Effective workspace grant intersection is empty.",
      threadId: input.threadId,
    });
  }
  return undefined;
};
