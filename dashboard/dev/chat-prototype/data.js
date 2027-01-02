// Fake data for the prototype. Names, numbers and answers are invented.
const CLAUDE_MODELS = ["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"];
const GPT_MODELS = ["GPT-6.2 Sol", "GPT-6 Terra"];
const GEMINI_MODELS = ["Gemini 4 Neon", "Gemini 4 Carbon"];
const TYPES = {
  claude: { label: "Claude", models: CLAUDE_MODELS, efforts: ["Low", "Medium", "High", "Extra high"] },
  gpt: { label: "GPT", models: GPT_MODELS, efforts: ["Low", "Medium", "High", "Extra high"] },
  gemini: { label: "Gemini", models: GEMINI_MODELS, efforts: ["Low", "Medium", "High"] },
};
// state: free | busy (its ticket runs; chat still answers at once) | quota | offline
const WORKERS = [
  { id: "worker1", type: "claude", state: "busy", waiting: 3, left: 41 },
  { id: "worker2", type: "claude", state: "busy", waiting: 1, left: 62 },
  { id: "worker3", type: "claude", state: "free", waiting: 0, left: 88 },
  { id: "worker4", type: "claude", state: "offline", waiting: 0, left: 57, note: "Offline for 2 h" },
  { id: "worker5", type: "claude", state: "busy", waiting: 0, left: 74 },
  { id: "worker6", type: "claude", state: "busy", waiting: 2, left: 35 },
  { id: "worker7", type: "claude", state: "free", waiting: 0, left: 12 },
  { id: "master-codex", type: "gpt", state: "free", waiting: 0, left: 81 },
  { id: "worker1-codex", type: "gpt", state: "busy", waiting: 1, left: 67 },
  { id: "worker1-codex2", type: "gpt", state: "quota", waiting: 0, left: 0, until: "18:40", note: "Out of quota until 18:40" },
  { id: "worker2-codex", type: "gpt", state: "busy", waiting: 2, left: 53 },
  { id: "worker1-gemini", type: "gemini", state: "free", waiting: 0, left: 73 },
];

const SLOW_ANSWER = `The plan shows the problem: PostgreSQL reads **all 2.4 million orders** to find the 50 newest ones for one clinic. There is an index on \`clinic_id\`, but none that also gives the order by date, so it sorts about 31,000 rows every time.

One index that covers both fixes it:

\`\`\`sql
CREATE INDEX CONCURRENTLY orders_clinic_created
  ON orders (clinic_id, created_at DESC)
  INCLUDE (status, total);
\`\`\`

\`CONCURRENTLY\` keeps the table writable while the index is built. It can't run inside a transaction, so give it its own migration.

### What to expect

| Option | Reads | Time | Index size |
|---|--:|--:|--:|
| Today | 31,204 | 840 ms | 52 MB |
| \`clinic_id, created_at\` | 50 | 3 ms | 74 MB |
| The same, with \`INCLUDE\` | 50 | under 1 ms | 96 MB |

The first two rows come from your plan. The last is my estimate, so run it once on a copy:

1. Create the index.
2. Run \`VACUUM ANALYZE orders\`, or the table is still read for each row.
3. Look for \`Index Only Scan\` in the new plan.

If it works, you can drop the old index on \`clinic_id\`. The new one answers those queries too.`;

const STREAM_ANSWER = `You can move with about **five minutes** of read-only time, if the new server is filled while the old one still runs.

### Before the day

1. Install PostgreSQL 18 next to the old version, on another port.
2. Create the same roles and extensions.
3. Start logical replication, and let it catch up. For 60 GB, plan two to three hours.

### The switch

- Put the app in read-only mode.
- Wait until the lag is zero:

\`\`\`sql
SELECT slot_name, confirmed_flush_lsn, pg_current_wal_lsn()
FROM pg_replication_slots;
\`\`\`

- Copy the sequence values. Logical replication does not copy them, and this is the step people forget.
- Point the app to the new port and test one write.

### If something is wrong

Keep the old server stopped but untouched for a week. Going back is only changing the port again, as long as nobody has written to the new one. After the first real write, going back means losing that data, so decide within the first few minutes.`;

const CHATS = [
  { id: "orders", title: "Slow query on the orders page", when: "Today", who: { level: "auto" }, worker: "worker5", model: "Opus 5.6", effort: "Medium",
    messages: [
      { role: "user", text: "The orders page takes almost a second for big clinics. This is the query plan. What should I change?", files: [{ name: "query-plan.png", src: "query-plan.png", alt: "Query plan: a sort over 31,204 rows from a scan of orders, 840 milliseconds in total" }] },
      { role: "assistant", text: SLOW_ANSWER, state: "done", worker: "worker5", model: "Opus 5.6" },
      { role: "user", text: "Can I build it during the day, or should I wait for the night?" },
      { role: "assistant", text: "During the day is fine. `CONCURRENTLY` doesn't block reads or writes. It only makes the disk busier for a few minutes.\n\nTwo things to check first: about 200 MB of free disk, and no long transaction running, because the build waits for it to end. If it fails half-way, it leaves an invalid index behind. Drop that one and start again.", state: "done", worker: "worker5", model: "Opus 5.6" },
    ] },
  { id: "pg18", title: "Plan for moving to PostgreSQL 18", when: "Today", who: { level: "type", type: "claude", model: "Sonnet 5.6" }, worker: "worker3", model: "Sonnet 5.6", effort: "Medium",
    messages: [
      { role: "user", text: "We run PostgreSQL 15 with about 60 GB. How do we move to 18 with as little downtime as possible?" },
      { role: "assistant", text: "", state: "writing", full: STREAM_ANSWER, from: 430, worker: "worker3", model: "Sonnet 5.6",
        agents: [
          { name: "Read the PostgreSQL 18 release notes", state: "done", line: "Done · 6 pages · 21k tokens" },
          { name: "Check which extensions are ready for 18", state: "running", line: "Reading postgis.net" },
        ] },
    ] },
  { id: "phone", title: "Check Vietnamese phone numbers", when: "Today", who: { level: "auto" }, worker: "worker2", model: "Sonnet 5.6", effort: "Low",
    messages: [
      { role: "user", text: "Write a check for Vietnamese mobile numbers, with and without +84." },
      { role: "assistant", text: "A mobile number has nine digits after the `0` or `+84`, and starts with 3, 5, 7, 8 or 9. So", state: "failed", error: "worker2 lost its connection while it was answering.", worker: "worker2", model: "Sonnet 5.6",
        retry: "A mobile number has nine digits after the `0` or `+84`, and starts with 3, 5, 7, 8 or 9:\n\n```js\nconst MOBILE = /^(?:\\+84|0)[35789]\\d{8}$/;\n\nMOBILE.test(\"0912345678\");   // true\nMOBILE.test(\"+84912345678\"); // true\nMOBILE.test(\"091234567\");    // false, one digit short\n```\n\nRemove spaces and dots first, because people type both." },
    ] },
  { id: "invoice", title: "Explain the new invoice rules", when: "Today", who: { level: "auto" }, worker: null,
    messages: [
      { role: "user", text: "What changes for a small company with the new e-invoice rules? Keep it short." },
      { role: "assistant", text: "", state: "waiting", full: "I'd start with three questions: when you must send the invoice, which details it must carry, and how a mistake is corrected. Tell me what kind of company it is, and I'll look up the current text for each." },
    ] },
  { id: "review", title: "Second opinion on the login flow", when: "Yesterday", who: { level: "worker", worker: "worker1-codex2", model: "GPT-6.2 Sol", effort: "High" }, worker: "worker1-codex2", model: "GPT-6.2 Sol", effort: "High",
    messages: [
      { role: "user", text: "Here is our login flow: ID and password, then a 30-day cookie. What would you worry about first?" },
      { role: "assistant", text: "The 30 days. A stolen cookie works for a month, and a changed password doesn't end it unless you store sessions on the server.\n\nI'd keep the 30 days, but store each session, end all of them when the password changes, and ask for the password again before anything that can't be undone.", state: "done", worker: "worker1-codex2", model: "GPT-6.2 Sol" },
      { role: "user", text: "Show me how the sessions table would look." },
      { role: "assistant", text: "", state: "blocked", full: "One row per signed-in browser is enough:\n\n```sql\nCREATE TABLE sessions (\n  id         bytea PRIMARY KEY,  -- hash of the cookie, never the cookie\n  user_id    bigint NOT NULL REFERENCES users ON DELETE CASCADE,\n  created_at timestamptz NOT NULL DEFAULT now(),\n  expires_at timestamptz NOT NULL\n);\n```\n\nDelete all rows for a user when the password changes." },
    ] },
  { id: "dalat", title: "Three days in Da Lat in March", when: "Yesterday", who: { level: "auto" }, worker: "worker3", model: "Sonnet 5.6", effort: "Medium",
    messages: [
      { role: "user", text: "Three days in Da Lat in March with two children. Not too much driving, please." },
      { role: "assistant", text: "March is dry and mild, about 12 to 26 °C, so plan outdoors in the morning and bring one warm layer each.\n\n- **Day 1:** the lake and the night market, all on foot.\n- **Day 2:** the old train to Trai Mat, then a strawberry farm.\n- **Day 3:** Datanla waterfall, early, before the buses.", state: "done", worker: "worker4", model: "Opus 5.6" },
      { role: "user", text: "The children are 4 and 7. Is the waterfall fine for them?" },
      { role: "notice", text: "worker4 went offline. worker3 continues from this conversation.", detail: "It has read all the messages above. What worker4 looked up on the web is not carried over." },
      { role: "assistant", text: "For the 7-year-old, yes. For the 4-year-old, only the walk down to the first fall: it's short, with steps and a rail. The alpine coaster usually wants small children to sit with an adult, so ask at the ticket desk.\n\nIf you'd rather have no steps at all, the flower garden fills the same morning.", state: "done", worker: "worker3", model: "Sonnet 5.6" },
    ] },
  ...[["Names for the new meeting room", "Previous 7 days"], ["Shorten the welcome email", "Previous 7 days"], ["What a VACUUM really does", "Previous 7 days"],
    ["Compare three label printers", "December"], ["Checklist for a new laptop", "December"]].map(([title, when], n) => ({
    id: `old${n}`, title, when, who: { level: "auto" }, worker: "worker3", model: "Sonnet 5.6", effort: "Medium",
    messages: [{ role: "user", text: `${title}, please.` }, { role: "assistant", text: "This older chat has no text in the prototype. Write a message to go on from here.", state: "done", worker: "worker3", model: "Sonnet 5.6" }],
  })),
];

const PROJECTS = [
  { id: "booking", title: "Clinic booking site", who: { level: "auto" }, startMode: "Suggest when it is big", limit: 3,
    worker: "worker3", model: "Opus 5.6", effort: "Medium",
    instructions: "Booking site for 14 small clinics. Most visitors are on a phone and not used to forms.\n\nUI text in Vietnamese and English. Times are always Asia/Ho_Chi_Minh. Never send a real message from a test.",
    notes: [
      { id: 1, title: "Text messages go through the clinic's own sender name", by: "You, 29 Dec" },
      { id: 2, title: "Clinics close at noon for 90 minutes, so there are two blocks of slots a day", by: "From Opening hours, 30 Dec" },
      { id: 3, title: "Reviews are done by another kind of AI than the one that wrote the code", by: "You, 30 Dec" },
    ],
    repos: [{ name: "clinic/booking-site", branch: "main" }, { name: "clinic/booking-api", branch: "main" }],
    files: [{ name: "clinic-list.csv", size: "12 KB" }, { name: "brand-colours.pdf", size: "640 KB" }, { name: "old-booking-form.png", size: "210 KB" }],
    made: [{ name: "search-before-after.png", size: "96 KB", thread: "search" }, { name: "slots-check.json", size: "8 KB", thread: "hours" }],
    usage: [["Coordinator", "84k"], ["Booking form", "412k"], ["Faster search", "268k"], ["Opening hours", "190k"], ["Other threads", "151k"]],
    threads: [
      { id: "form", title: "Booking form accepts wrong phone numbers", state: "working", worker: "worker5", model: "Opus 5.6", effort: "High", by: "auto", branch: "wip/booking-form", tokens: "412k", time: "26 min",
        line: "Running the form tests, 18 of 24 pass",
        brief: "Visitors can send the form with a phone number that is too short. Check Vietnamese numbers, with and without +84, show the error next to the field, and keep what was typed. Repository clinic/booking-site, folder src/booking.",
        agents: [
          { name: "Find every place that reads a phone number", state: "done", line: "Done · 11 files · 38k tokens · 2 min" },
          { name: "Try the form at 360 px and with a screen reader", state: "running", line: "Opening the form in a browser · 54k tokens · 4 min" },
          { name: "Write the error texts in Vietnamese", state: "done", line: "Done · 9k tokens · 40 s" },
        ],
        messages: [
          { role: "assistant", text: "The check exists, but only the desktop form uses it. The phone form has its own copy that accepts any eight digits. I'll give both one shared check in `src/booking/phone.ts`." },
          { role: "activity", text: "Changed 4 files · ran the tests twice" },
          { role: "user", text: "Please also accept numbers with spaces and dots." },
          { role: "assistant", text: "Yes. Spaces and dots are removed before the check, and the number is stored without them." },
        ] },
      { id: "reminder", title: "Appointment reminders by text message", state: "question", worker: "worker2", model: "Sonnet 5.6", effort: "Medium", by: "auto", branch: "wip/reminders", tokens: "96k", time: "12 min",
        line: "Waiting for your answer",
        question: "When should the reminder go out? One message costs about 800 ₫.",
        options: ["The day before", "2 hours before", "Both"],
        brief: "Send patients a reminder before the appointment. Repository clinic/booking-api, folder src/messages. Ask before you choose the time.",
        messages: [{ role: "assistant", text: "The sending part is ready and tested against the fake sender. The time is a setting, so each clinic can change it later. I only need the default." }] },
      { id: "payment", title: "Deposit by QR payment", state: "failed", worker: "worker2-codex", model: "GPT-6.2 Sol", effort: "Medium", by: "auto", branch: "wip/qr-deposit", tokens: "55k", time: "8 min",
        line: "The bank's test server refused the connection three times",
        brief: "Take a deposit with a QR code when a clinic asks for one. Use the bank's test server only. Repository clinic/booking-api.",
        messages: [{ role: "assistant", text: "The code is written and its own tests pass. The last step fails: the bank's test server refuses the connection. Nothing was pushed except my branch.\n\nTheir status page announces maintenance until 16:00, so a retry after that will probably work." }] },
      { id: "calendar", title: "Review the calendar sync", state: "quota", worker: "worker1-codex2", model: "GPT-6.2 Sol", effort: "High", by: "you", branch: "wip/calendar-review", tokens: "0", time: "",
        line: "worker1-codex2 is out of quota until 18:40", blockedUntil: "18:40",
        brief: "Read the calendar sync and report what could lose or double an appointment. Don't change code. You asked for worker1-codex2.",
        messages: [] },
      { id: "search", title: "Faster clinic search", state: "review", worker: "worker6", model: "Opus 5.6", effort: "Medium", by: "auto", branch: "wip/clinic-search", tokens: "268k", time: "41 min",
        line: "Search answers in 40 ms instead of 900 ms. 31 tests pass.", approval: "Push commit a41f9c2 to main in clinic/booking-site",
        brief: "Search takes about a second when a visitor types a district. Find out why and fix it. Repository clinic/booking-site.",
        messages: [{ role: "assistant", text: "Search now takes 40 ms instead of 900 ms for the slowest district.\n\n- The page asked for every clinic with all its opening hours. Now it asks for names only.\n- Typing waits 150 ms before it searches.\n- Names without accents match too: *da lat* finds *Đà Lạt*.\n\nAll 31 tests pass. It is on my branch. To go live it has to be pushed to `main`, which needs your approval." }] },
      { id: "privacy", title: "Shorter privacy text", state: "review", worker: "worker1-codex", model: "GPT-6.2 Sol", effort: "Medium", by: "auto", branch: "wip/privacy-text", tokens: "31k", time: "6 min",
        line: "412 words became 140, in both languages",
        brief: "Shorten the privacy text under the booking form. Keep every fact. Repository clinic/booking-site.",
        messages: [{ role: "assistant", text: "The text went from 412 to 140 words, in Vietnamese and English. No fact was dropped. Please read it once before it goes live." }] },
      { id: "hours", title: "Opening hours with a lunch break", state: "working", worker: "worker1", model: "Sonnet 5.6", effort: "Medium", by: "auto", branch: "wip/opening-hours", tokens: "190k", time: "",
        line: "In the queue of worker1, 2 tickets before it", queued: true,
        brief: "Let a clinic set two blocks of opening hours a day. Repository clinic/booking-api.", messages: [] },
      { id: "admin", title: "Admin page for opening hours", state: "idle", worker: null, model: "", by: "auto", branch: "", tokens: "0", time: "",
        line: "Starts when Opening hours with a lunch break is finished",
        brief: "A page where a clinic edits its hours. Needs the two blocks per day from the other thread first.", messages: [] },
      { id: "setup", title: "Project setup and test data", state: "resolved", worker: "worker7", model: "Haiku 5.5", effort: "Low", by: "auto", branch: "wip/setup", tokens: "31k", time: "6 min",
        line: "14 clinics and 300 sample appointments", brief: "Create test data from clinic-list.csv.",
        messages: [{ role: "assistant", text: "The test database has 14 clinics and 300 appointments, all with invented names." }] },
    ],
    messages: [
      { role: "user", text: "Three things today. The form accepts wrong phone numbers, patients should get a reminder, and search is slow. And let worker1-codex2 review the calendar sync." },
      { role: "assistant", text: "These don't touch each other, so they run side by side. The review goes to worker1-codex2, as you said.", worker: "worker3", model: "Opus 5.6", state: "done" },
      { role: "cards", ids: ["form", "reminder", "calendar"] },
      { role: "event", id: "search", text: "Faster clinic search is ready for review" },
      { role: "assistant", text: "Search is done, and it's the biggest win of the day. Look at the result before you approve the push: the list now leaves out clinics without opening hours.", worker: "worker3", model: "Opus 5.6", state: "done" },
      { role: "user", text: "Good. What else should we do this week?" },
      { role: "assistant", text: "Two things would help the clinics most. Both are small, and neither touches the form.", worker: "worker3", model: "Opus 5.6", state: "done" },
      { role: "suggest", items: [
        { title: "Let patients cancel from the text message", who: "Auto · Claude or GPT" },
        { title: "Show the next free slot in the search list", who: "Auto · Claude or GPT" },
      ] },
      { role: "event", id: "payment", text: "Deposit by QR payment failed" },
    ] },
  { id: "labels", title: "Label printing", who: { level: "type", type: "gpt" }, startMode: "Start at once", limit: 2, worker: "worker3", model: "Opus 5.6", effort: "Medium",
    instructions: "Labels for samples and medicine. 50 × 30 mm.", notes: [], repos: [{ name: "clinic/labels", branch: "main" }], files: [], made: [], usage: [["Coordinator", "12k"]], threads: [],
    messages: [{ role: "assistant", text: "The project is ready. Tell me what to do first, and I'll start it as a thread.", worker: "worker3", model: "Opus 5.6", state: "done" }] },
];

const NEW_ANSWER = `This is the prototype, so the answer is invented. In the real page, the chosen worker writes here, and the text appears as it is written.

- **Stop** ends the answer and keeps what is already there.
- You can edit your last message and get a new answer.
- If the worker goes away, another one continues, and you see a note about it.

\`\`\`bash
# code gets its own block, with a copy button
bun run check:changed
\`\`\``;
