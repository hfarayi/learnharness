import type { PluginFrontendContext, PluginSessionViewInput } from "learnharness-plugin-api";
import { connectPad } from "./live-client.ts";
import type { Paper } from "./live-model.ts";
import { mountSheet, type LiveInk } from "./sheet.ts";
import type { SessionSheet, Sheets } from "./state.ts";

export function liveInk(client: ReturnType<typeof connectPad>): LiveInk {
  return {
    start: (tool, point) => client.edit({ type: "stroke", tool, points: [point] }),
    points(start, points) {
      for (let offset = 0; offset < points.length; offset += 256)
        client.edit({ type: "points", start, points: points.slice(offset, offset + 256) });
    },
    undo: () => { client.edit({ type: "undo" }); },
    clear: () => { client.edit({ type: "clear" }); },
  };
}

interface Pairing { owner: string; socket: string; url: string; qr: string }

export function mountPairedSheet(container: HTMLElement, ctx: PluginFrontendContext, sheets: Sheets,
  state: SessionSheet, input: PluginSessionViewInput, signal: AbortSignal) {
  const panel = document.createElement("section");
  panel.className = "drawing-pad-pair";
  panel.hidden = true;
  panel.setAttribute("aria-label", "iPad pairing");
  const status = document.createElement("p"); status.setAttribute("role", "status");
  const qr = document.createElement("img"); qr.alt = "iPad pairing QR code"; qr.hidden = true;
  const link = document.createElement("a"); link.textContent = "Open companion pad"; link.target = "_blank"; link.rel = "noopener noreferrer"; link.hidden = true;
  const end = document.createElement("button"); end.type = "button"; end.textContent = "End pairing";
  panel.append(status, qr, link, end);
  let stop: (() => void) | undefined, attempt = 0;
  let disposed = false;
  const mounted = mountSheet(container, ctx, sheets, state, input, signal, () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden && !stop) void pair();
  }, true);
  container.append(panel);
  const close = () => {
    attempt++; stop?.(); stop = undefined;
    qr.removeAttribute("src"); link.removeAttribute("href");
    qr.hidden = link.hidden = panel.hidden = true;
  };
  end.onclick = close;
  async function pair() {
    const ticket = ++attempt;
    status.textContent = state.draft ? "Starting pairing…" : "Wait for the drawing sheet, then reopen pairing.";
    if (!state.draft) return;
    let pairing: Pairing;
    try { pairing = await ctx.call("pair-pad") as Pairing; }
    catch (error) {
      if (ticket === attempt) status.textContent = error instanceof Error ? error.message : "Could not start pairing.";
      return;
    }
    const unpair = () => { void ctx.call("unpair-pad", pairing.owner).catch(() => {}); };
    if (disposed || ticket !== attempt || !state.draft) { unpair(); return; }
    mounted.flush();
    const draftId = state.draft.id, size = mounted.viewportSize();
    const serializePaper = (): Paper => {
      const { width, height, background, backgroundColor, color } = state.draft!;
      return { width, height, background, backgroundColor, color, viewportWidth: size.width, viewportHeight: size.height };
    };
    let paper = serializePaper(), applying = false;
    const client = connectPad(pairing.socket, pairing.owner, board => {
      if (!board.paper || state.draft?.id !== draftId || state.draft.strokes === board.history) return;
      applying = true;
      try { sheets.update(state, board.history); } finally { applying = false; }
    }, message => { status.textContent = message === "Connected" ? "Scan with your iPad camera." : message; });
    const off = sheets.onChange(reason => {
      if (applying || (reason !== "sheet" && reason !== "ink")) return;
      if (state.draft?.id !== draftId) { close(); return; }
      if (reason === "sheet") {
        const next = serializePaper();
        if (next.background !== paper.background || next.color !== paper.color || next.backgroundColor !== paper.backgroundColor) {
          paper = next; client.edit({ type: "paper", paper });
        }
      } else if (!state.draft.strokes.length && client.board().history.length) {
        client.edit({ type: "consume", entries: client.board().history.map(entry => [entry.key, entry.points.length]) });
      }
    });
    stop = () => { off(); client.close(); mounted.setLive(); unpair(); };
    mounted.setLive(liveInk(client), size);
    client.edit({ type: "seed", paper, history: state.draft.strokes.map((stroke, i) => ({ ...stroke, key: `initial:${i}` })) });
    qr.src = pairing.qr; qr.hidden = false; link.href = pairing.url; link.hidden = false;
  }
  const dispose = () => {
    if (disposed) return;
    disposed = true; close(); mounted.dispose(); panel.remove();
    signal.removeEventListener("abort", dispose);
  };
  signal.addEventListener("abort", dispose, { once: true });
  return { ...mounted, dispose };
}
