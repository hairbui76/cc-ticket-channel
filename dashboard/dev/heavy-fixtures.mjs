// Tickets in the numbers and shapes of a busy broker, for `mock-server.mjs --heavy`: about 2,400 in all,
// 159 queued, 8 running, 7 failed and 403 done that nobody acknowledged, most of the queue one goal's
// parts, several coordinators, and bodies that start the way coordinators write them. Deterministic.

const HOUR = 60; // fixture() takes minutes before now
const DAY = 24 * HOUR;

/** A small seeded generator, so every start shows the same board. */
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const AREAS = ["sign-in page", "worker watcher", "usage chart", "token price table", "lease view", "ticket list", "notification settings",
  "session reset", "Telegram pairing", "release script", "migration runner", "CI card", "Gemini adapter", "chat composer", "model tiers grid",
  "backup job", "events index", "files route", "mobile drawer", "operator guide"];
const WORK = [
  ["Fix", "the {a} loses its state after a reconnect", "fix"], ["Write", "a short test for the {a}", "test"],
  ["Review", "the change to the {a} and list what could break in production", "review"], ["Document", "the {a} in both languages", "docs"],
  ["Measure", "how long the {a} takes with a full database", "bench"], ["Move", "the {a} into its own module without a change in behaviour", "split"],
  ["Find", "out why the {a} shows yesterday's numbers", "triage"], ["Add", "labels for screen readers to the {a}", "a11y"],
];
const LEADS = ["GOAL: ", "", "Task: ", "## Goal\n", "", "**GOAL:** "];
const TAIL = `

REPO: base origin/main, new worktree, branch wip/this-ticket.
CHECK: run the gate once after the last edit. Do not touch the changelog.
FINISH: one commit, plain subject. Report: sha, CI result, what is left.`;

const DONE = [
  "Done. Commit `4f2c9a1` on the wip branch, CI passed.\n\n## What changed\n\n- One query instead of three\n- The list keeps its place after a reload\n\n| Check | Result |\n|---|---|\n| Typecheck | passed |\n| Tests | 41 passed |\n\nLeft: nothing.",
  "**Result:** fixed and verified with a script.\n\n1. Reproduced the fault with two sessions.\n2. Moved the check inside the transaction.\n\n```ts\nconst row = await db`SELECT id FROM tickets WHERE id=${id} FOR UPDATE`;\n```\n\nSee [the run](https://example.com/runs/118).",
  "No code change needed. The numbers are right; the chart's axis started at the wrong day. Details in the report file.",
];
const FAILED = [
  "BLOCKED: the sandbox has no network, so the package index could not be read.",
  "Error: usage limit reached for this worker; the turn stopped after 14 minutes.",
  "BLOCKED: the spec names two owners for this table and they disagree. Which one should win?",
  "Session reset by operator: the session that claimed this ticket was replaced.",
  "Tests failed: 3 of 212. The migration runs twice when two brokers start together.",
  "Error: the worker stopped responding during the final gate run.",
];

/** tools: fixture, addQuestion, tickets, events and actors of the mock server; coordinator: its own ID. */
export function addHeavyFixtures({ fixture, addQuestion, tickets, events, actors, coordinator }) {
  const rand = random(66);
  const pick = list => list[Math.floor(rand() * list.length)];
  const claude = ["worker1", "worker2", "C", "quota-6", "fable-7"];
  const gpt = ["worker1-codex", "master-codex", "B", "review-4", "credits-5"];
  const workers = [...claude, ...gpt, "worker1-gemini"];
  const coordinators = [coordinator, coordinator, "label-lead", "release-lead"];
  const MODEL = { claude: ["claude-opus-5-6", "claude-sonnet-5-5"], gpt: ["gpt-6.2-codex", "gpt-6.2-sol"], gemini: ["gemini-3.5-pro"] };
  const family = worker => claude.includes(worker) ? "claude" : gpt.includes(worker) ? "gpt" : "gemini";

  function add(id, worker, body, status, times, extra = {}) {
    const { owner = pick(coordinators), ...fields } = extra;
    const ticket = fixture(id, worker, body, status, times);
    ticket.tier = null;
    Object.assign(ticket, { size: pick(["S", "M", "M", "L"]) }, fields);
    if (ticket.claimed_at != null) Object.assign(ticket, { model: pick(MODEL[family(worker)]), effort: pick(["medium", "high"]), model_source: "worker" });
    // The coordinator that assigned it, as the broker's assigned event names it.
    for (let i = events.length - 1; i >= 0 && events[i].ticket_id === id; i--) if (events[i].kind === "assigned") events[i].actor = owner;
    return ticket;
  }
  const work = n => {
    const [verb, text, kind] = WORK[n % WORK.length];
    const area = AREAS[(n * 7) % AREAS.length];
    return { id: `${kind}-${area.toLowerCase().replaceAll(" ", "-")}`, body: `${LEADS[n % LEADS.length]}${verb} ${text.replace("{a}", area)}.${TAIL}` };
  };

  // Acknowledged and cancelled history: 14 days of it, oldest first.
  const HISTORY = 1795;
  for (let n = 0; n < HISTORY; n++) {
    const { id, body } = work(n);
    const created = 14 * DAY - n * ((13.4 * DAY) / HISTORY);
    const took = 4 + rand() * 50;
    const kind = rand();
    const status = kind < 0.06 ? "cancelled" : kind < 0.11 ? "failed" : "done";
    const goal = n % 3 ? `g${12 + Math.floor(n / 45)}` : null;
    add(goal ? `${goal}-${id}-${n}` : `${id}-${n}`, pick(workers), body, status, {
      created, claimed: status === "cancelled" ? null : created - 2, finished: created - took, acked: status === "cancelled" ? null : created - took - 20,
      result: status === "cancelled" ? "Cancelled by operator: no longer needed." : pick(status === "done" ? DONE : FAILED) });
  }
  // Done and nobody looked: 403 with what the plain fixtures leave, mostly two goals' parts.
  const waitingAck = [...tickets.values()].filter(t => ["done", "failed"].includes(t.status) && !t.acknowledged);
  const doneBefore = waitingAck.filter(t => t.status === "done").length;
  const failedBefore = waitingAck.length - doneBefore;
  for (let n = 0; n < 403 - doneBefore; n++) {
    const created = 15 * HOUR - n * 2.1;
    const times = { created, claimed: created - 3, finished: Math.max(1, created - 3 - rand() * 30), result: pick(DONE) };
    if (n % 5 < 3) {
      const opus = n % 2;
      add(`label66-${opus ? "opus" : "sol"}-part_${String(100 + n).padStart(3, "0")}`, opus ? pick(claude) : pick(gpt),
        `GOAL: label part_${100 + n} of the corpus with the 66-class scheme.\n\nFILES: parts/part_${100 + n}.jsonl (400 rows).${TAIL}`, "done", times, { goal: "label66", size: "M", owner: "label-lead" });
    } else {
      const { id, body } = work(n + 3);
      add(`${id}-r${n}`, pick(workers), body, "done", times, { goal: n % 4 === 1 ? "web-chat" : n % 4 === 2 ? "g41" : null });
    }
  }
  for (let n = 0; n < 7 - failedBefore; n++) {
    const { id, body } = work(n * 5 + 2);
    add(`${id}-f${n}`, pick(workers), body, "failed", { created: 400 - n * 50, claimed: 395 - n * 50, finished: 360 - n * 50, result: FAILED[n % FAILED.length] },
      { goal: n % 2 ? "web-chat" : null });
  }
  // Eight running, one of them long over its estimate; the plain fixtures run two (B and C) already.
  const RUNNING = [["worker1", "label66-opus-part_001", 11], ["worker2", "web-chat-storage", 26], ["worker1-codex", "label66-sol-part_001", 6],
    ["master-codex", "release-notes-check", 3], ["worker1-gemini", "screenshots-compare", 14], ["fable-7", "board-measure", 95]];
  for (const [worker, id, minutes] of RUNNING) {
    const label = /part_(\d+)/.exec(id);
    const { body } = work(minutes);
    add(id, worker, label ? `GOAL: label part_${label[1]} of the corpus with the 66-class scheme.${TAIL}` : body, "running",
      { created: minutes + 12, claimed: minutes }, { goal: label ? "label66" : id.startsWith("web") ? "web-chat" : null, size: minutes > 60 ? "M" : "L", owner: label ? "label-lead" : undefined });
    actors[worker].current = id;
  }
  addQuestion("web-chat-storage", "worker2", "The conversation table can keep the whole thread in one row or one row per message. One row per message makes search easy but costs about four times the writes. Which one?",
    { asked: 6, wait: 20 });
  // 159 queued: 70 parts of one goal on five workers, 26 waiting for one worker, the rest mixed; some blocked.
  let queued = [...tickets.values()].filter(t => t.status === "queued").length;
  const queue = (id, worker, body, extra, age) => { add(id, worker, body, "queued", { created: age }, extra); queued++; };
  for (let n = 1; n <= 70; n++) {
    queue(`label66-sol-part_${String(n + 1).padStart(3, "0")}`, ["worker1-codex", "master-codex", "B", "credits-5", "review-4"][n % 5],
      `GOAL: label part_${n + 1} of the corpus with the 66-class scheme.\n\nFILES: parts/part_${n + 1}.jsonl (400 rows).${TAIL}`, { goal: "label66", size: "M", owner: "label-lead" }, 180 - n);
  }
  for (let n = 0; n < 26; n++) {
    const { id, body } = work(n * 3 + 1);
    queue(`${id}-q${n}`, "worker1", body, { goal: n % 2 ? "web-chat" : null }, 110 - n * 2);
  }
  for (let n = 0; queued < 159; n++) {
    const { id, body } = work(n * 5 + 4);
    queue(n % 3 ? `${id}-w${n}` : `g42-${id}-${n}`, pick(workers), body, {}, 62 - n);
  }
  for (const [n, deps] of [["web-chat-storage"], ["web-chat-storage", "web-chat-api"], ["label66-sol-part_070", "label66-opus-part_001"]].entries()) {
    const id = ["web-chat-api", "web-chat-ui", "label66-merge"][n];
    add(id, ["worker2", "C", "worker1"][n], ["GOAL: the HTTP API for conversations, with paging.", "GOAL: the chat page from the approved prototype.", "GOAL: merge all label66 parts and check the class balance."][n] + TAIL,
      "blocked", { created: 30 - n }, { dependencies: deps, goal: n === 2 ? "label66" : "web-chat", size: "L", owner: n === 2 ? "label-lead" : coordinator });
  }
}
