import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import QRCode from "qrcode";
import { applyEdit, emptyBoard, type Edit, type Operation, type Paper } from "./live-model.ts";
import type { Point } from "./strokes.ts";

const protocol = "drawing-pad";
const limit = 16 * 1024 * 1024;
const token = () => randomBytes(32).toString("base64url");
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const number = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
const integer = (value: unknown): value is number => number(value, 1, Number.MAX_SAFE_INTEGER) && Number.isInteger(value);
const key = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,48}:\d{1,16}$/.test(value);
const points = (value: unknown, max: number): value is Point[] => Array.isArray(value) && value.length <= max &&
  value.every(p => object(p) && number(p.x, -1e6, 1e6) && number(p.y, -1e6, 1e6) && number(p.pressure, 0, 1));
const paper = (value: unknown): value is Paper => object(value) &&
  number(value.width, 0, 10000) && number(value.height, 0, 10000) &&
  number(value.viewportWidth, 1, 10000) && number(value.viewportHeight, 1, 10000) &&
  typeof value.background === "string" && value.background.length <= 12 * 1024 * 1024 &&
  /^(?:data:image\/png;base64,[A-Za-z0-9+/=]+)?$/.test(value.background) &&
  [value.color, value.backgroundColor].every(color => typeof color === "string" &&
    /^[a-z0-9#().,% /+-]{1,128}$/i.test(color));
function validEdit(edit: unknown, owner: boolean): edit is Edit {
  if (!object(edit)) return false;
  switch (edit.type) {
    case "seed": return owner && paper(edit.paper) && Array.isArray(edit.history) && edit.history.length <= 4000 &&
      edit.history.every(e => object(e) && key(e.key) && ["pen", "eraser", "clear"].includes(String(e.tool)) && points(e.points, 100_000));
    case "paper": return owner && paper(edit.paper);
    case "consume": return owner && Array.isArray(edit.entries) && edit.entries.length <= 4000 &&
      edit.entries.every(e => Array.isArray(e) && e.length === 2 && key(e[0]) && number(e[1], 0, 100_000));
    case "stroke": return (edit.tool === "pen" || edit.tool === "eraser") && points(edit.points, 256) && !!edit.points.length;
    case "points": return integer(edit.start) && points(edit.points, 256) && !!edit.points.length;
    case "undo": case "clear": return true;
    default: return false;
  }
}

export function padListener(host: string, port: number, directory: string) {
  if (!isIPv4(host) || host === "0.0.0.0" || !Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Set LH_DRAW_PAD_HOST to a specific laptop IPv4 address and LH_DRAW_PAD_PORT to a valid port.");
  const assets = new Map<string, { mime: string; body: Buffer }>(([
    ["/", "text/html; charset=utf-8", "companion.html"],
    ["/pad.js", "text/javascript; charset=utf-8", "companion.js"],
    ["/pad.css", "text/css; charset=utf-8", "styles.css"],
  ] as const).map(([route, mime, file]) => [route, { mime, body: readFileSync(join(directory, file)) }]));
  const http = createServer((request, response) => {
    const asset = request.method === "GET" && request.headers.host === authority && assets.get(request.url ?? "");
    response.setHeader("Cache-Control", "no-store");
    if (!asset) { response.writeHead(404).end(); return; }
    response.writeHead(200, {
      "Content-Type": asset.mime, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src ws://" + authority + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    }).end(asset.body);
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: limit, handleProtocols: () => protocol });
  let authority = "";
  let room: ReturnType<typeof newRoom> | undefined;
  function newRoom() {
    return { owner: token(), guest: token(), board: emptyBoard,
      writer: new Map<string, { last: number; socket: WebSocket; owner: boolean }>(), ownerDeadline: Date.now() + 60_000 };
  }
  function stop(owner?: string) {
    if (!room || (owner !== undefined && owner !== room.owner)) return;
    room = undefined;
    for (const ws of sockets.clients) ws.close(4001, "Pairing ended");
  }
  function send(ws: WebSocket, message: string) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > limit) { ws.terminate(); return; }
    ws.send(message);
  }
  http.on("upgrade", (request, socket, head) => {
    const current = room, origin = String(request.headers.origin ?? "");
    const [label, secret, ...rest] = (request.headers["sec-websocket-protocol"] ?? "").split(/,\s*/);
    const owner = !!current && secret === current.owner && /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin);
    const guest = !!current && secret === current.guest && origin === "http://" + authority;
    if (!current || request.headers.host !== authority || request.url !== "/sync" || label !== protocol || rest.length || (!owner && !guest)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
    }
    sockets.handleUpgrade(request, socket, head, ws => {
      let writer: ReturnType<typeof current.writer.get>;
      let client: string;
      const helloTimeout = setTimeout(() => { if (!writer) ws.close(1008, "Missing hello"); }, 5000);
      ws.on("error", () => ws.terminate());
      ws.on("close", () => {
        clearTimeout(helloTimeout);
        if (owner && writer && current.writer.get(client)?.socket === ws) current.ownerDeadline = Date.now() + 60_000;
      });
      ws.on("message", data => {
        if (room !== current) { ws.close(4001); return; }
        let value: unknown;
        try { value = JSON.parse(data.toString()); } catch { ws.close(1008); return; }
        if (!object(value)) { ws.close(1008); return; }
        if (!writer) {
          if (value.type !== "hello" || typeof value.client !== "string" || !/^[\w-]{16,48}$/.test(value.client)) { ws.close(1008); return; }
          client = value.client;
          const previous = current.writer.get(client);
          if ((previous && previous.owner !== owner) || (!previous && current.writer.size >= 32)) { ws.close(1008); return; }
          previous?.socket.close(4002, "Connection replaced");
          writer = { last: previous?.last ?? 0, socket: ws, owner }; current.writer.set(client, writer);
          if (owner) current.ownerDeadline = Infinity;
          send(ws, JSON.stringify({ type: "snapshot", board: current.board, last: writer.last }));
          return;
        }
        if (writer.socket !== current.writer.get(client)?.socket) return;
        if (value.type !== "edit" || !integer(value.sequence) || value.sequence !== writer.last + 1 ||
          !validEdit(value.edit, owner) || (!current.board.paper && value.edit.type !== "seed")) { ws.close(1008, "Invalid drawing edit"); return; }
        const operation: Operation = { client, sequence: value.sequence, edit: value.edit };
        const updated = applyEdit(current.board, operation);
        if (updated.history.length > 4000 || updated.history.reduce((total, entry) => total + entry.points.length, 0) > 200_000) {
          ws.close(1008, "Drawing limit reached"); return;
        }
        current.board = updated; writer.last = value.sequence;
        const message = JSON.stringify({ type: "edit", operation });
        for (const target of current.writer.values()) send(target.socket, message);
      });
    });
  });
  const heartbeat = setInterval(() => {
    if (room && Date.now() > room.ownerDeadline) stop();
    for (const ws of sockets.clients) send(ws, '{"type":"heartbeat"}');
  }, 5000);
  const ready = new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, () => {
      const address = http.address();
      if (!address || typeof address === "string") { reject(new Error("Missing pad listener address")); return; }
      authority = `${host}:${address.port}`; resolve();
    });
  });
  return {
    async pair() {
      await ready;
      stop();
      const current = room = newRoom();
      const url = `http://${authority}/#${current.guest}`;
      const qr = await QRCode.toDataURL(url, { width: 256, margin: 2 });
      return { owner: current.owner, socket: `ws://${authority}/sync`, url, qr };
    },
    stop,
    close() {
      clearInterval(heartbeat); stop();
      for (const ws of sockets.clients) ws.terminate();
      sockets.close(); http.close();
    },
  };
}
