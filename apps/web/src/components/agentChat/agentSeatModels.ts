import type { SeatKind } from "./agentSeats.logic";

export interface SeatModel {
  readonly model: string;
  readonly effort: string;
}

/** The model each seat is meant to run on; null takes any. Edit here to change the plan. */
export const SEAT_MODELS: Record<SeatKind, SeatModel | null> = {
  "front-door": { model: "claude-fable-5-2", effort: "medium" },
  runner: { model: "claude-sonnet-5-5", effort: "high" },
  orchestrator: { model: "gemini-4-neon", effort: "high" },
  gate: { model: "gpt-6.2-sol", effort: "high" },
  worker: null,
  helper: null,
};
