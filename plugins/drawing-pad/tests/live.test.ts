import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { applyEdit, emptyBoard, type Board, type Edit, type Operation } from "../src/live-model.ts";
import { padListener } from "../src/live-server.ts";

test("paired clients stream pressure and edits, then resume from an acknowledged snapshot", { timeout: 10_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "drawing-pad-relay-"));
  for (const asset of ["companion.html", "companion.js", "styles.css"]) writeFileSync(join(directory, asset), asset);
  const listener = padListener("127.0.0.1", 0, directory);
  const clients: WebSocket[] = [];
  try {
    const { owner, socket, url } = await listener.pair();
    const companion = new URL(url), guest = companion.hash.slice(1);
    assert.equal((await fetch(new URL("/api/chat", url))).status, 404);
    assert.equal((await fetch(url)).status, 200);
    for (const [credential, origin] of [["invalid", companion.origin], [guest, "http://example.test"], [owner, "http://example.test"]]) {
      const bad = new WebSocket(socket, ["drawing-pad", credential!], { origin });
      const [error] = await once(bad, "error");
      assert.match(error.message, /403/);
    }

    async function connect(token: string, origin: string, client: string) {
      const ws = new WebSocket(socket, ["drawing-pad", token], { origin });
      clients.push(ws);
      let board: Board = emptyBoard, last = 0;
      ws.on("message", data => {
        const message = JSON.parse(data.toString());
        if (message.type === "snapshot") { board = message.board; last = message.last; }
        if (message.type === "edit") board = applyEdit(board, message.operation as Operation);
      });
      await once(ws, "open");
      const received = once(ws, "message");
      ws.send(JSON.stringify({ type: "hello", client }));
      await received;
      return { ws, board: () => board, last: () => last };
    }

    const laptop = await connect(owner, "http://localhost:3000", "linux-laptop-client");
    let ipad = await connect(guest, companion.origin, "ipad-safari-client");
    let laptopSeq = 0, ipadSeq = 0;
    async function edit(from: "laptop" | "ipad", value: Edit) {
      const observed = [once(laptop.ws, "message"), once(ipad.ws, "message")];
      (from === "laptop" ? laptop : ipad).ws.send(JSON.stringify({
        type: "edit", sequence: from === "laptop" ? ++laptopSeq : ++ipadSeq, edit: value,
      }));
      await Promise.all(observed);
      assert.deepEqual(laptop.board(), ipad.board());
    }

    await edit("laptop", { type: "seed", paper: { width: 0, height: 0, viewportWidth: 800, viewportHeight: 400,
      background: "", backgroundColor: "rgb(0, 0, 0)", color: "#ffffff" }, history: [] });
    await edit("ipad", { type: "stroke", tool: "pen", points: [{ x: 4, y: 8, pressure: .2 }] });
    await edit("ipad", { type: "points", start: 1, points: [{ x: 8, y: 10, pressure: .9 }] });
    assert.equal(laptop.board().history[0]?.points[1]?.pressure, .9);
    await edit("laptop", { type: "stroke", tool: "eraser", points: [{ x: 8, y: 10, pressure: .5 }] });
    await edit("ipad", { type: "undo" });
    assert.equal(laptop.board().history.length, 1);
    await edit("laptop", { type: "clear" });
    assert.equal(ipad.board().history.at(-1)?.tool, "clear");
    await edit("ipad", { type: "undo" });
    ipad.ws.terminate();
    await once(ipad.ws, "close");

    const onLaptop = once(laptop.ws, "message");
    laptop.ws.send(JSON.stringify({ type: "edit", sequence: ++laptopSeq, edit: {
      type: "stroke", tool: "pen", points: [{ x: 9, y: 11, pressure: .4 }],
    } }));
    await onLaptop;
    ipad = await connect(guest, companion.origin, "ipad-safari-client");
    assert.equal(ipad.last(), ipadSeq);
    assert.deepEqual(ipad.board(), laptop.board());
    await edit("ipad", { type: "stroke", tool: "pen", points: [{ x: 9, y: 10, pressure: .7 }] });
    assert.equal(laptop.board().history.length, 3);

    const closed = once(ipad.ws, "close");
    listener.stop(owner);
    assert.equal((await closed)[0], 4001);
  } finally {
    for (const client of clients) client.terminate();
    listener.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
