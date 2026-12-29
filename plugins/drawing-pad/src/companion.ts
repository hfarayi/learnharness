import type { PluginButtonProps, PluginFrontendContext } from "learnharness-plugin-api";
import type { Paper } from "./live-model.ts";
import { connectPad } from "./live-client.ts";
import { liveInk } from "./paired-sheet.ts";
import { mountSheet, type MountedSheet } from "./sheet.ts";
import { Sheets } from "./state.ts";

const token = location.hash.slice(1);
const container = document.querySelector<HTMLElement>("main")!;
const status = document.querySelector<HTMLElement>("#connection")!;
const controller = new AbortController();
const sheets = new Sheets(() => {}, () => {}, () => color);
const state = sheets.session("paired", "teaching");
let mounted: MountedSheet | undefined;
let paper: Paper | undefined;
let color = "#ffffff";

const ui: Pick<PluginFrontendContext["ui"], "mountButton" | "mountMarkdown"> = {
  mountMarkdown() { throw new Error("The paired sheet receives its frozen reference from the laptop."); },
  mountButton(target: HTMLElement, initial: PluginButtonProps) {
    const button = document.createElement("button"); button.type = "button";
    let props = initial;
    function render() {
      button.disabled = !!props.disabled; button.dataset.variant = props.variant ?? "outline";
      button.title = props.title ?? props.label;
      button.setAttribute("aria-label", props.label);
      if (props.iconOnly && props.icon) button.innerHTML = props.icon;
      else button.textContent = props.label;
    }
    button.onclick = () => { void props.onClick(); };
    render(); target.append(button);
    return { update(next: Partial<PluginButtonProps>) { props = { ...props, ...next }; render(); }, dispose() { button.remove(); } };
  },
};

if (!/^[\w-]{43}$/.test(token)) status.textContent = "Scan the pairing code in LearnHarness.";
else {
  let storage: Storage | undefined;
  try { storage = sessionStorage; } catch {}
  const client = connectPad(`ws://${location.host}/sync`, token, board => {
    if (!board.paper) return;
    if (board.paper !== paper) {
      paper = board.paper; color = paper.color;
      if (!state.draft) sheets.create(state, { ...paper, pixelRatio: 1 });
      else state.draft = { ...state.draft, ...paper, revision: state.draft.revision + 1 };
    }
    sheets.update(state, board.history);
    if (!mounted) {
      mounted = mountSheet(container, { ui }, sheets, state, undefined, controller.signal, undefined, true);
      mounted.setLive(liveInk(client), { width: paper.viewportWidth, height: paper.viewportHeight });
    }
  }, message => {
    status.textContent = message === "Connected" ? "" : message;
    status.hidden = !status.textContent;
  }, storage);
}
