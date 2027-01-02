// The Tickets board (dashboard/board-model.js, markdown.js): what could lose or mislabel a ticket, and
// that a worker's result cannot become a script link.
import { expect, test } from "bun:test";
import { join } from "node:path";

const load = (file: string): Promise<any> => import(join(import.meta.dir, "..", "dashboard", file));
const model = await load("board-model.js");
const { markdown } = await load("markdown.js");

test("every ticket is in exactly one column, by its status, acknowledgement and open question", () => {
  const rows: [string, boolean, boolean, string][] = [
    // status, acknowledged, has an open question → column
    ["queued", false, false, "waiting"], ["blocked", false, false, "waiting"], ["running", false, false, "running"],
    ["running", false, true, "needs"], ["failed", false, false, "needs"], ["done", false, false, "review"],
    ["done", true, false, "done"], ["failed", true, false, "done"], ["failed", true, true, "done"], ["cancelled", false, false, "done"],
    ["some-new-status", false, false, "needs"], // unknown: shown where somebody looks, not dropped
  ];
  for (const [status, acknowledged, question, column] of rows) {
    expect([status, acknowledged, question, model.columnOf({ id: "t", status, acknowledged: acknowledged ? 1 : 0 }, question)])
      .toEqual([status, acknowledged, question, column]);
  }
});

test("piles keep every ticket once, in order, and only pile up tickets of one goal or one numbered series", () => {
  const ticket = (id: string, goal: string | null = null) => ({ id, goal, worker: "B", status: "queued" });
  const tickets = [
    ticket("docs", "web"), ...[1, 2, 3, 4, 5].map(n => ticket(`part_00${n}`, "labels")), ticket("fix-1"), ticket("api", "web"),
    ...[1, 2, 3, 4].map(n => ticket(`bench-${n}`)), ticket("part_006", "labels"), ticket("asked", "labels"),
  ];
  const entries = model.pileUp(tickets, { single: (t: any) => t.id === "asked" });
  expect(entries.map((e: any) => e.ticket?.id ?? [e.label, e.tickets.map((t: any) => t.id)])).toEqual([
    "docs", ["labels", ["part_001", "part_002", "part_003", "part_004", "part_005", "part_006"]], "fix-1", "api",
    ["bench", ["bench-1", "bench-2", "bench-3", "bench-4"]], "asked",
  ]);
});

test("a title is the work, not a label, a path or the repository; without one it is the ID", () => {
  const title = (body: string) => model.ticketTitle({ id: "t-1", body });
  expect(title("GOAL: make the Tickets tab easy to read.\n\nREPO: x/y")).toBe("make the Tickets tab easy to read");
  expect(title("Follow-up ticket t-1 (continues t-0):\n**GOAL:** Fix the limiter")).toBe("Fix the limiter");
  expect(title("REPO: x/y, base origin/main\nPATHS: ts/core.ts\n\n## Goal\n\nShow the lease holder")).toBe("Show the lease holder");
  expect(title("Mục tiêu: sửa lỗi đăng nhập")).toBe("sửa lỗi đăng nhập");
  expect(title("")).toBe("t-1");
});

test("filters survive the address, and what is no filter is dropped", () => {
  const filters = { show: ["needs"], type: ["codex", "gemini"], goal: "label66", worker: "worker1", owner: "master", q: "a&b=ü #1", group: "worker" };
  expect(model.readFilters(model.splitHash(`#tickets/t-1?${model.writeFilters(filters)}`).search)).toEqual(filters);
  expect(model.readFilters("show=nope&goal=%3Cb%3E&group=x")).toEqual({ show: [], type: [], goal: "", worker: "", owner: "", q: "", group: "none" });
});

test("a result links only to http and https, and its markup stays text", () => {
  const h = (tag: string, attributes: any = {}, ...children: any[]) => ({ tag, ...attributes, children: children.flat(9) });
  const nodes = (node: any): any[] => (typeof node === "object" ? [node, ...node.children.flatMap(nodes)] : []);
  const tree = markdown(h, "[x](javascript:evil) [y](https://ok.test/a) <img src=x onerror=evil>\n- [z](data:text/html,evil)\n\n| a |\n|---|\n| [w](JavaScript:evil) |");
  expect(nodes(tree).filter(n => n.href != null).map(n => n.href)).toEqual(["https://ok.test/a"]);
  expect(nodes(tree).some(n => n.tag === "img")).toBe(false);
});
