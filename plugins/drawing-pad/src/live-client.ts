import { applyEdit, emptyBoard, type Board, type Edit, type Operation } from "./live-model.ts";

interface Snapshot { type: "snapshot"; board: Board; last: number }
interface Update { type: "edit"; operation: Operation }
type Message = Snapshot | Update | { type: "heartbeat" };

export function connectPad(url: string, token: string, change: (board: Board) => void,
  status: (text: string) => void, storage?: Storage) {
  const storageKey = "learnharness-pad:" + token;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let client = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  let next = 0, pending: Operation[] = [];
  try {
    const saved = storage?.getItem(storageKey);
    if (saved) ({ client, next, pending } = JSON.parse(saved));
  } catch { /* Drawing can still resume while this document is alive. */ }
  let confirmed = emptyBoard, board = emptyBoard;
  let ws: WebSocket | undefined, ready = false, closed = false, lastMessage = 0, retry = 250;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    try { storage?.setItem(storageKey, JSON.stringify({ client, next, pending })); } catch {}
  };
  const publish = () => {
    const updated = pending.reduce(applyEdit, confirmed);
    if (updated !== board) { board = updated; change(board); }
  };
  const send = (operation: Operation) => {
    if (ready && ws?.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ type: "edit", sequence: operation.sequence, edit: operation.edit }));
  };
  function connect() {
    if (closed) return;
    clearTimeout(timer);
    ready = false;
    ws?.close();
    const socket = ws = new WebSocket(url, ["drawing-pad", token]);
    lastMessage = Date.now();
    socket.onopen = () => socket.send(JSON.stringify({ type: "hello", client }));
    socket.onmessage = ({ data }) => {
      if (socket !== ws) return;
      lastMessage = Date.now();
      const message = JSON.parse(data) as Message;
      if (message.type === "snapshot") {
        confirmed = message.board;
        pending = pending.filter(operation => operation.sequence > message.last);
        next = Math.max(next, message.last);
        ready = true; retry = 250;
        for (const operation of pending) send(operation);
        status("Connected");
        save();
      } else if (message.type === "edit") {
        confirmed = applyEdit(confirmed, message.operation);
        if (message.operation.client === client) {
          pending = pending.filter(operation => operation.sequence > message.operation.sequence);
          save();
          // The optimistic draft already contains this edit. Acknowledgment
          // alone must not advance the native submission revision.
          return;
        }
      } else return;
      publish();
    };
    socket.onclose = ({ code }) => {
      if (ws !== socket || closed) return;
      ready = false;
      if (code === 4001 || code === 4002 || code === 1008) {
        closed = true; clearInterval(watchdog);
        window.removeEventListener("online", connect);
        document.removeEventListener("visibilitychange", visible);
        status(code === 1008 ? "Drawing sync rejected an edit. Your local ink is still visible." : "Pairing unavailable. Scan the current code on the laptop.");
        return;
      }
      status("Reconnecting…");
      timer = setTimeout(connect, retry);
      retry = Math.min(5000, retry * 2);
    };
  }
  const visible = () => { if (!document.hidden) connect(); };
  const watchdog = setInterval(() => { if (!document.hidden && Date.now() - lastMessage > 16_000) connect(); }, 5000);
  window.addEventListener("online", connect);
  document.addEventListener("visibilitychange", visible);
  connect();
  return {
    edit(edit: Edit): number {
      const operation = { client, sequence: ++next, edit };
      pending.push(operation); save();
      board = applyEdit(board, operation); change(board); send(operation);
      return next;
    },
    board: () => board,
    close() {
      closed = true; ready = false; clearTimeout(timer); clearInterval(watchdog);
      window.removeEventListener("online", connect); document.removeEventListener("visibilitychange", visible);
      ws?.close();
    },
  };
}
