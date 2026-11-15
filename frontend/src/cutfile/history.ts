import type { ProjectState } from "./types";

/**
 * Undo/redo over full ProjectState checkpoints (max depth 100). Every `apply` is a checkpoint,
 * except consecutive applies with the same `coalesce` key within COALESCE_MS (a slider drag),
 * which update the present in place so one drag is one undo step.
 */
export const MAX_HISTORY = 100;
const COALESCE_MS = 1200;

export interface History {
  past: ProjectState[];
  present: ProjectState;
  future: ProjectState[];
  coalesceKey: string | null;
  coalesceAt: number;
}

export type HistoryAction =
  | { type: "reset"; state: ProjectState }
  | { type: "apply"; fn: (s: ProjectState) => ProjectState; coalesce?: string; now: number }
  | { type: "undo" }
  | { type: "redo" };

export const initHistory = (state: ProjectState): History => ({
  past: [],
  present: state,
  future: [],
  coalesceKey: null,
  coalesceAt: 0,
});

const same = (a: ProjectState, b: ProjectState) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function historyReducer(h: History, a: HistoryAction): History {
  switch (a.type) {
    case "reset":
      return initHistory(a.state);
    case "apply": {
      const next = a.fn(h.present);
      if (same(next, h.present)) return h;
      if (a.coalesce && a.coalesce === h.coalesceKey && a.now - h.coalesceAt < COALESCE_MS) {
        return { ...h, present: next, future: [], coalesceAt: a.now };
      }
      return {
        past: [...h.past, h.present].slice(-MAX_HISTORY),
        present: next,
        future: [],
        coalesceKey: a.coalesce ?? null,
        coalesceAt: a.now,
      };
    }
    case "undo": {
      if (!h.past.length) return h;
      return {
        past: h.past.slice(0, -1),
        present: h.past[h.past.length - 1],
        future: [h.present, ...h.future],
        coalesceKey: null,
        coalesceAt: 0,
      };
    }
    case "redo": {
      if (!h.future.length) return h;
      return {
        past: [...h.past, h.present].slice(-MAX_HISTORY),
        present: h.future[0],
        future: h.future.slice(1),
        coalesceKey: null,
        coalesceAt: 0,
      };
    }
  }
}
