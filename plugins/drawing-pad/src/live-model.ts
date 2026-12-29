import type { Point, Stroke } from "./strokes.ts";

export interface Paper {
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  background: string;
  backgroundColor: string;
  color: string;
}
export interface Entry extends Stroke { key: string }
export interface Board { paper?: Paper; history: Entry[] }
export type Edit =
  | { type: "seed"; paper: Paper; history: Entry[] }
  | { type: "paper"; paper: Paper }
  | { type: "stroke"; tool: "pen" | "eraser"; points: Point[] }
  | { type: "points"; start: number; points: Point[] }
  | { type: "undo" | "clear" }
  | { type: "consume"; entries: [string, number][] };
export interface Operation { client: string; sequence: number; edit: Edit }
export const emptyBoard: Board = { history: [] };
export const keyFor = (operation: Operation) => `${operation.client}:${operation.sequence}`;

export function applyEdit(board: Board, operation: Operation): Board {
  const { client, edit } = operation;
  const { history } = board;
  switch (edit.type) {
    case "seed": return board.paper ? board : { paper: edit.paper, history: edit.history };
    case "paper": return { ...board, paper: edit.paper };
    case "stroke": return { ...board, history: [...history, { key: keyFor(operation), tool: edit.tool, points: edit.points }] };
    case "points": {
      const index = history.findIndex(entry => entry.key === `${client}:${edit.start}`);
      const entry = history[index];
      if (!entry || entry.points.length + edit.points.length > 100_000) return board;
      const updated = history.slice();
      updated[index] = { ...entry, points: [...entry.points, ...edit.points] };
      return { ...board, history: updated };
    }
    case "undo": return { ...board, history: history.slice(0, -1) };
    case "clear": return history.length && history.at(-1)?.tool !== "clear"
      ? { ...board, history: [...history, { key: keyFor(operation), tool: "clear", points: [] }] } : board;
    case "consume": {
      const sizes = new Map(edit.entries);
      return { ...board, history: history.filter(entry => sizes.get(entry.key) !== entry.points.length) };
    }
  }
}
