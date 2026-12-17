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
  "disallowed_model_spawn",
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
    /(?:^|[^a-z0-9])destructive_host_db(?:$|[^a-z0-9])|\.t3[\\/]userdata\b|(?:^|[^a-z0-9])host_system_mutation(?:$|[^a-z0-9])|(?:^|[^a-z0-9])bootloader_or_disk_mutation(?:$|[^a-z0-9])|\/etc\/fstab\b|\bmkfs(?:\.[a-z0-9_-]+)?\b|\bdd\s+if=/i,
  ],
  ["secrets_access", /(?:^|[^a-z0-9])secrets_access(?:$|[^a-z0-9])/i],
  [
    "disallowed_model_spawn",
    /(?:^|[^a-z0-9])disallowed_model_spawn(?:$|[^a-z0-9])|(?:^|[^a-z0-9])disallowed_provider_spawn(?:$|[^a-z0-9])|(?:^|[^a-z0-9])unapproved_model_spawn(?:$|[^a-z0-9])/i,
  ],
];

const UNATTENDED_ALLOWED_CHILD_CEILINGS = new Set<string>([
  "auto-accept-edits",
  "auto",
  "full-access",
]);

const CHILD_CEILING_RANK: Readonly<Record<string, number>> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

const GUARD_POLICY_RANK: Readonly<Record<EffectiveAuthority["activeGuardPolicy"], number>> = {
  deny: 0,
  ask: 1,
  allow: 2,
};

const ceilingRank = (ceiling: string): number =>
  Object.hasOwn(CHILD_CEILING_RANK, ceiling) ? CHILD_CEILING_RANK[ceiling]! : -1;

const narrowChildCeiling = (requested: string, parentCeiling: string): string =>
  ceilingRank(requested) <= ceilingRank(parentCeiling) ? requested : parentCeiling;

const narrowGuardPolicy = (
  requested: EffectiveAuthority["activeGuardPolicy"],
  parentPolicy: EffectiveAuthority["activeGuardPolicy"],
): EffectiveAuthority["activeGuardPolicy"] =>
  GUARD_POLICY_RANK[requested] <= GUARD_POLICY_RANK[parentPolicy] ? requested : parentPolicy;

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

const intersectScopePair = (a: string, b: string): string | undefined => {
  if (findOwnerOnlyAction([a, b]) !== undefined) return undefined;
  const normalizedA = normalizeScopePath(a);
  const normalizedB = normalizeScopePath(b);
  if (normalizedA.length === 0 || normalizedB.length === 0) return undefined;
  if (isScopeWithin(normalizedA, normalizedB)) return normalizedA;
  if (isScopeWithin(normalizedB, normalizedA)) return normalizedB;
  return undefined;
};

export const intersectScopeLists = (
  grants: ReadonlyArray<string>,
  bounds: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const result: Array<string> = [];
  const seen = new Set<string>();
  for (const grant of grants) {
    for (const bound of bounds) {
      const intersected = intersectScopePair(grant, bound);
      if (intersected !== undefined && !seen.has(intersected)) {
        seen.add(intersected);
        result.push(intersected);
      }
    }
  }
  return result;
};

const intersectGrantsWithLease = (
  grants: ReadonlyArray<string>,
  worktreeLease: string | null,
): ReadonlyArray<string> => {
  if (worktreeLease === null) return [];
  return intersectScopeLists(grants, [worktreeLease]);
};

export const intersectAuthorityWithParent = (
  child: EffectiveAuthority,
  parent: EffectiveAuthority,
): EffectiveAuthority => {
  const narrowedLease =
    child.worktreeLease === null || parent.worktreeLease === null
      ? null
      : (intersectScopePair(child.worktreeLease, parent.worktreeLease) ?? null);
  const narrowedGrants = intersectScopeLists(
    child.explicitWorkspaceGrants,
    parent.explicitWorkspaceGrants,
  );
  const narrowedCeiling = narrowChildCeiling(child.childCeiling, parent.childCeiling);
  const narrowedGuardPolicy = narrowGuardPolicy(child.activeGuardPolicy, parent.activeGuardPolicy);
  return computeEffectiveAuthority(
    {
      ...child,
      explicitWorkspaceGrants: narrowedGrants,
      activeGuardPolicy: narrowedGuardPolicy,
      childCeiling: narrowedCeiling,
      worktreeLease: narrowedLease,
    },
    child.leaseGeneration,
  );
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
