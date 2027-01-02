// The prototype's page logic. Everything is in memory: reload to start over.
(() => {
  const $ = id => document.getElementById(id);
  const SVG = "http://www.w3.org/2000/svg";
  const ICONS = {
    menu: "M4 7h16M4 12h16M4 17h16", plus: "M12 5v14M5 12h14", search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4",
    attach: "M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.3 3.3 0 0 1 4.7 4.7l-8.500 8.500a1.700 1.700 0 0 1-2.400-2.400L14.500 7",
    send: "M12 19V5M6 11l6-6 6 6", stop: "M7 7h10v10H7z", down: "M6 9l6 6 6-6", back: "M15 5l-7 7 7 7", close: "M6 6l12 12M18 6L6 18",
    more: "M5 12h.01M12 12h.01M19 12h.01", copy: "M9 9h11v11H9zM5 15H4V4h11v1", edit: "M4 20l4-1L19 8l-3-3L5 16zM14 7l3 3", again: "M20 11a8 8 0 1 0-2 6M20 5v6h-6",
    folder: "M3 6h6l2 2h10v11H3z", file: "M6 3h8l4 4v14H6zM14 3v4h4", panel: "M4 5h16v14H4zM14 5v14", trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
    sun: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.500 1.500M17.500 17.500L19 19M5 19l1.500-1.500M17.500 6.500L19 5",
    moon: "M20 14.500A8.500 8.500 0 0 1 9.500 4 8.500 8.500 0 1 0 20 14.500z", system: "M3 5h18v11H3zM9 20h6M12 16v4", end: "M12 5v14M6 13l6 6 6-6",
  };
  function icon(name) {
    const svg = document.createElementNS(SVG, "svg");
    for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", class: `wc-svg wc-svg-${name}`, "aria-hidden": "true" })) svg.setAttribute(k, v);
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", ICONS[name]);
    svg.append(path);
    return svg;
  }
  function h(tag, props = {}, ...kids) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else if (key === "value") node.value = value;
      else node.setAttribute(key, value === true ? "" : value);
    }
    node.append(...kids.flat().filter(kid => kid != null && kid !== false));
    return node;
  }
  const button = (text, run, kind = "", more = {}) => h("button", { type: "button", class: `button small ${kind}`, onclick: run, ...more }, text);
  const iconButton = (name, label, run, more = {}) => h("button", { type: "button", class: "button ghost wc-icon", "aria-label": label, title: label, onclick: run, ...more }, icon(name));
  const say = text => { $("announce").textContent = ""; requestAnimationFrame(() => { $("announce").textContent = text; }); };
  const phone = matchMedia("(width < 720px)");
  let uid = 100;

  function toast(text, action) {
    const box = $("toast");
    box.replaceChildren(text, ...(action ? [h("button", { type: "button", class: "wc-toast-action", onclick: () => { box.hidden = true; action.run(); } }, action.label)] : []));
    box.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { box.hidden = true; }, 6000);
  }

  // ---------- who answers ----------
  const workerOf = id => WORKERS.find(worker => worker.id === id);
  const canAnswer = worker => worker.state === "free" || worker.state === "busy";
  // Auto never picks Gemini, nor an account with 10% or less left. For threads a waiting queue counts too.
  function best(type, forThread, model) {
    return WORKERS.filter(w => canAnswer(w) && (type ? w.type === type : w.type !== "gemini" && w.left > 10) && (!model || TYPES[w.type].models.includes(model)))
      .sort((a, b) => (forThread ? (a.state === "busy") - (b.state === "busy") || a.waiting - b.waiting : 0) || b.left - a.left)[0];
  }
  const modelsFor = who => who.level === "worker" ? TYPES[workerOf(who.worker).type].models
    : who.level === "type" ? TYPES[who.type].models : [...CLAUDE_MODELS, ...GPT_MODELS];
  const effortsFor = who => TYPES[who.level === "worker" ? workerOf(who.worker).type : who.level === "type" ? who.type : "claude"].efforts;
  const whoName = who => who.level === "worker" ? who.worker : who.level === "type" ? TYPES[who.type].label : "Auto";
  const whoLabel = who => [whoName(who), who.model].filter(Boolean).join(" · ");
  function stateText(worker, forThread) {
    if (worker.state === "quota" || worker.state === "offline") return worker.note;
    if (worker.state === "free") return "Free";
    const queue = worker.waiting ? `, ${worker.waiting} waiting` : "";
    return `On a ticket${queue}${forThread && !worker.waiting ? ", starts after it" : ""}`;
  }
  // -> { worker, model, effort } or { blocked: why }
  function resolve(who, forThread) {
    const worker = who.level === "worker" ? workerOf(who.worker) : best(who.level === "type" ? who.type : null, forThread, who.model);
    if (!worker) return { blocked: "No worker that fits can answer now." };
    if (!canAnswer(worker)) return { worker: worker.id, until: worker.until, blocked: worker.state === "quota" ? `${worker.id} is out of quota until ${worker.until}` : `${worker.id} is offline` };
    const model = who.model ?? (forThread || worker.type !== "claude" ? TYPES[worker.type].models[0] : "Sonnet 5.6");
    return { worker: worker.id, model, effort: who.effort ?? "Medium" };
  }

  // ---------- routes ----------
  let newWho = { level: "auto" };
  let route = { page: "new" };
  const drafts = new Map(); // composer nodes, so that a draft survives a visit elsewhere
  const go = hash => { if (location.hash === hash) render(); else location.hash = hash; };
  function readRoute() {
    const [page, id, part, tid] = location.hash.slice(1).split("/");
    const chat = page === "chat" && CHATS.find(item => item.id === id);
    const project = page === "project" && PROJECTS.find(item => item.id === id);
    if (chat) return { page, chat };
    if (!project) return { page: "new" };
    const thread = part === "thread" ? project.threads.find(item => item.id === tid) : null;
    return { page, project, thread, view: thread ? "thread" : part === "overview" || part === "context" ? part : "talk" };
  }
  const link = (...parts) => `#${parts.join("/")}`;

  // ---------- writing an answer ----------
  const streams = new Map(); // message -> timer
  function write(message, full, { owner, from = 0, done } = {}) {
    clearInterval(streams.get(message));
    Object.assign(message, { full, text: full.slice(0, from), state: "writing", error: null });
    const words = full.slice(from).match(/\s*\S+/g) ?? [];
    let n = 0;
    let wait = from ? 0 : 9; // about half a second before the first word, as measured for a warm session
    const timer = setInterval(() => {
      if (wait-- > 0) return;
      message.text += words[n++] ?? "";
      if (n === 1 && !from) return render(); // "is reading" goes, the worker's name comes
      if (n < words.length) return updateMessage(message);
      finish(message, owner, "done");
      done?.();
    }, 55);
    streams.set(message, timer);
  }
  function finish(message, owner, state) {
    clearInterval(streams.get(message));
    streams.delete(message);
    message.state = state;
    for (const agent of message.agents ?? []) if (agent.state === "running") Object.assign(agent, state === "done" ? { state: "done", line: "Done · 4 pages · 33k tokens" } : { state: "stopped", line: "Stopped with the answer" });
    say(state === "done" ? "The answer is complete." : "The answer was stopped.");
    const next = owner.next;
    owner.next = null;
    // After Stop the queued message is not sent: it goes back into the message box.
    if (next && state !== "done") [...drafts.values()].find(box => box.owner === owner)?.restore(next);
    render();
    if (next && state === "done") send(owner, next.text, next.files);
  }
  const isThread = owner => "brief" in owner;
  const writing = owner => owner.messages.find(message => message.state === "writing");
  const stop = owner => { const message = writing(owner); if (message) finish(message, owner, "stopped"); };

  // ---------- sending ----------
  function send(owner, text, files = []) {
    if (writing(owner)) {
      owner.next = { text: owner.next ? `${owner.next.text}\n\n${text}`.trim() : text, files: [...owner.next?.files ?? [], ...files] };
      return render();
    }
    owner.messages.push({ role: "user", text, files });
    if (isThread(owner)) steer(owner);
    else if (PROJECTS.includes(owner)) coordinate(owner, text);
    else answer(owner);
    render({ toEnd: true });
  }
  function answer(chat, message = { role: "assistant", text: "" }, full = NEW_ANSWER) {
    const last = chat.worker;
    const who = resolve(chat.who);
    if (!chat.messages.includes(message)) chat.messages.push(message);
    message.full = full;
    if (who.blocked) return Object.assign(message, { state: "blocked", waitingFor: false });
    // A chat stays with its worker while that one can answer and still fits the choice.
    const stay = last && chat.who.level !== "worker" && canAnswer(workerOf(last)) && (chat.who.level === "type" ? workerOf(last).type === chat.who.type : workerOf(last).type !== "gemini") && (!chat.who.model || TYPES[workerOf(last).type].models.includes(chat.who.model));
    const pick = stay ? { worker: last, model: chat.who.model ?? chat.model, effort: chat.who.effort ?? chat.effort } : who;
    if (last && last !== pick.worker) chat.messages.splice(chat.messages.indexOf(message), 0, { role: "notice", text: `Now answered by ${pick.worker}.`, detail: `It has read all the messages above. What ${last} looked up on the web is not carried over.` });
    Object.assign(chat, pick);
    Object.assign(message, { worker: pick.worker, model: pick.model });
    write(message, full, { owner: chat });
  }

  // The coordinator's part, played by a few simple rules. The real one is an agent with project tools.
  function coordinate(project, text) {
    const reply = (words, after) => {
      const message = { role: "assistant", text: "", worker: project.worker, model: project.model };
      project.messages.push(message);
      message.run = () => {
        Object.assign(message, { worker: project.worker, model: project.model });
        write(message, words, { owner: project, done: () => { after?.(); render(); } });
      };
      if (canAnswer(workerOf(project.worker))) message.run();
      else message.state = "blocked";
    };
    const remember = /^remember(?: that)?[:,]?\s+(.+)/is.exec(text);
    if (remember) {
      project.notes.push({ id: uid++, title: remember[1].trim(), by: "You, today" });
      return reply("Saved as a note. Every new thread will read it. You can see all notes under Context.");
    }
    const forget = /^forget(?: that| about)?[:,]?\s+(.+)/is.exec(text);
    if (forget) {
      const words = forget[1].toLowerCase().match(/[\p{L}\d]{4,}/gu) ?? [];
      const found = project.notes.find(note => words.some(word => note.title.toLowerCase().includes(word)));
      if (!found) return reply("I have no note about that.");
      project.notes = project.notes.filter(note => note !== found);
      return reply(`Forgotten: “${found.title}”. New threads won't read it. Threads that run already have it.`);
    }
    if (/\?\s*$/.test(text)) return reply("A short question like this I answer myself, without starting a thread. In the prototype, this is the whole answer.");
    const parts = text.split(/\n+|;\s*/).map(part => part.replace(/^[-*\d.\s]+/, "").trim()).filter(Boolean);
    const make = part => {
      const named = WORKERS.find(w => new RegExp(`\\b(?:let|use|with|by|to)\\s+${w.id}(?![\\w-])`, "i").test(part));
      const type = /\b(?:use|let|with|by)\s+(claude|gpt|gemini)\b/i.exec(part)?.[1].toLowerCase();
      const who = named ? { level: "worker", worker: named.id } : type ? { level: "type", type } : project.who;
      return { title: part.length > 60 ? `${part.slice(0, 57).trim()}…` : part, brief: part, choice: who, by: named || type ? "you" : "auto" };
    };
    const big = parts.length > 1 || project.repos.filter(repo => text.includes(repo.name.split("/")[1])).length > 1;
    if (project.startMode === START_MODES[1] || (big && project.startMode === START_MODES[0]))
      return reply(parts.length > 1 ? `That is ${parts.length} separate pieces of work. Start what you want:` : "I would do this as one thread:", () => project.messages.push({ role: "suggest", items: parts.map(part => ({ ...make(part), who: whoLabel(make(part).choice) })) }));
    reply(parts.length > 1 ? "These run side by side:" : "I'll start this as a thread.", () => startThreads(project, parts.map(make)));
  }
  const START_MODES = ["Suggest when it is big", "Always suggest", "Start at once"];
  function startThreads(project, items) {
    const ids = items.map(item => {
      const pick = resolve(item.choice ?? project.who, true);
      const full = project.threads.filter(t => t.state === "working" && !t.queued).length >= project.limit;
      const thread = { id: `t${uid++}`, title: item.title, brief: item.brief ?? item.title, by: item.by ?? "auto", choice: item.choice ?? project.who, worker: pick.worker ?? null, model: pick.model ?? "", effort: pick.effort, branch: "", tokens: "0", time: "", messages: [] };
      Object.assign(thread, pick.blocked ? { state: "quota", line: pick.blocked, blockedUntil: pick.until }
        : full ? { state: "working", queued: true, line: `Waits for a place, ${project.limit} threads run already` }
        : { state: "working", line: "Reading the repository" });
      project.threads.unshift(thread);
      return thread.id;
    });
    project.messages.push({ role: "cards", ids });
    render({ toEnd: true });
  }
  function steer(thread) {
    if (thread.state === "quota" || thread.queued || !thread.worker)
      return void thread.messages.push({ role: "notice", text: "Your message is kept.", detail: thread.state === "quota" ? `${thread.worker} reads it when it is back.` : "The thread reads it when it starts." });
    const message = { role: "assistant", text: "", worker: thread.worker, model: thread.model };
    thread.messages.push(message);
    if (["review", "resolved", "failed", "idle", "question"].includes(thread.state)) Object.assign(thread, { state: "working", line: "Working on your message", question: null, approval: null });
    write(message, "Understood. I'll include that and report back in the project.", { owner: thread });
  }

  // ---------- small parts ----------
  const STATES = {
    question: ["Waiting on you", "warn"], approval: ["Waiting on you", "warn"], quota: ["Waiting on you", "warn"], failed: ["Failed", "bad"], review: ["Ready for review", "ok"],
    working: ["Working", "info"], idle: ["Idle", ""], stopped: ["Stopped", ""], resolved: ["Resolved", ""],
  };
  const GROUPS = [["Waiting on you", ["question", "approval", "quota", "failed"]], ["Ready for review", ["review"]], ["Working", ["working"]], ["Idle", ["idle", "stopped"]], ["Resolved", ["resolved"]]];
  const groupState = thread => thread.approval ? "approval" : thread.state; // an open approval waits on the user
  const waitingCount = project => project.threads.filter(thread => GROUPS[0][1].includes(groupState(thread))).length;
  function statePill(thread) {
    const [text, tone] = thread.queued && thread.state === "working" ? ["In the queue", ""] : STATES[groupState(thread)];
    return h("span", { class: "pill", "data-tone": tone }, text);
  }
  function agentsBlock(agents, open) {
    const running = agents.filter(agent => agent.state === "running").length;
    return h("details", { class: "wc-agents", open },
      h("summary", {}, `${agents.length} subagents · ${running ? `${running} running` : "all finished"}`),
      h("ul", {}, agents.map(agent => h("li", { "data-state": agent.state }, h("span", { class: "wc-agent-dot", "aria-hidden": "true" }),
        h("span", { class: "wc-agent-name" }, agent.name), h("span", { class: "wc-agent-line" }, agent.line.replace(/(\d\S*) (?=tokens|files|min|s\b)/g, "$1\u00a0"))))));
  }
  const thumbs = files => files?.length ? h("div", { class: "wc-files" }, files.map(file => file.src
    ? h("a", { class: "wc-thumb", href: file.src, target: "_blank", rel: "noopener" }, h("img", { src: file.src, alt: file.alt ?? file.name }))
    : h("span", { class: "wc-chip" }, icon("file"), h("span", {}, file.name)))) : null;

  // The same actions in the conversation, in the pane and in the thread. The first answer wins.
  function actionsFor(project, thread) {
    const done = (change, text) => { Object.assign(thread, change); say(text); render(); };
    const note = text => project.messages.push({ role: "activity", text });
    if (thread.state === "question") return h("div", { class: "wc-ask" }, h("p", {}, thread.question), h("div", { class: "wc-row" },
      thread.options.map(option => button(option, () => {
        thread.messages.push({ role: "user", text: option });
        done({ state: "working", line: `Goes on with: ${option.toLowerCase()}`, question: null }, `Answered: ${option}`);
      })), thread === route.thread ? null : h("a", { class: "button small ghost", href: link("project", project.id, "thread", thread.id) }, "Write an answer")));
    if (thread.state === "quota") {
      const wait = thread.blockedUntil ? `Wait until ${thread.blockedUntil}` : "Wait";
      return h("div", { class: "wc-ask" },
        thread.waits ? h("p", {}, thread.blockedUntil ? `It starts after ${thread.blockedUntil}. You can still switch.` : "It starts when the worker is back. You can still switch.")
          : h("p", {}, thread.by === "you" ? "You chose this worker, so no other one takes over." : "The project default names this worker, so no other one takes over."),
        h("div", { class: "wc-row" }, thread.waits ? null : button(wait, () => done({ waits: true }, "It will wait.")),
          button("Switch worker", event => openPicker(event.currentTarget, { who: { level: "worker", worker: thread.worker, model: thread.model, effort: thread.effort }, forThread: true, pick: who => reassign(thread, who) }), "", { "aria-haspopup": "dialog" })));
    }
    if (thread.state === "failed") return h("div", { class: "wc-row" },
      button([icon("again"), "Retry"], () => done({ state: "working", line: "Trying again from where it stopped" }, "Retrying")),
      button("Close it", () => done({ state: "resolved", line: "Closed without a result" }, "Closed"), "ghost"));
    if (thread.state === "review") return h("div", { class: "wc-ask" },
      thread.approval ? h("p", {}, thread.approval) : null,
      h("div", { class: "wc-row" },
        thread.approval ? button("Approve push", () => { note(`${thread.title} is live on main`); done({ state: "resolved", line: "Pushed to main, approved by you", approval: null }, "Approved"); }, "primary") : null,
        button(thread.approval ? "Keep on its branch" : "Resolve", () => done({ state: "resolved", line: "Finished, kept on its branch", approval: null }, "Resolved"))));
    return null;
  }
  function threadCard(project, thread) {
    return h("article", { class: "wc-card", "data-state": thread.state },
      h("div", { class: "wc-card-top" }, h("a", { class: "wc-card-title", href: link("project", project.id, "thread", thread.id) }, thread.title), statePill(thread)),
      thread.state === "question" ? null : h("p", { class: "wc-card-line" }, thread.line),
      actionsFor(project, thread),
      h("p", { class: "wc-card-who" }, threadWho(thread)));
  }
  const threadWho = (thread, count = true) => [thread.worker ? [thread.worker, thread.model?.replace("-", "\u2011").replace(/ /g, "\u00a0")].filter(Boolean).join(" · ") : "No worker yet", thread.worker ? (thread.by === "you" ? "chosen by you" : "picked by Auto") : null,
    count && thread.agents?.some(a => a.state === "running") ? `${thread.agents.length} subagents` : null].filter(Boolean).join(" · ");

  // ---------- messages ----------
  const nodes = new WeakMap(); // message -> its body node, for word-by-word updates
  function updateMessage(message) {
    const body = nodes.get(message);
    if (!body?.isConnected) return;
    const log = $("log");
    const atEnd = nearEnd(log);
    body.replaceChildren(renderMarkdown(message.text));
    if (atEnd) log.scrollTop = log.scrollHeight;
  }
  const nearEnd = log => log.scrollHeight - log.scrollTop - log.clientHeight < 60;

  function messageNode(owner, message, isLastUser, project) {
    if (message.role === "user") {
      if (message.editing) return editForm(owner, message);
      return h("div", { class: "wc-msg wc-user" }, h("h2", { class: "sr-only" }, "You"), thumbs(message.files), h("div", { class: "wc-bubble" }, message.text),
        isLastUser && !project ? h("div", { class: "wc-tools" }, iconButton("edit", "Edit message", () => { message.editing = true; render(); document.querySelector(".wc-edit textarea").focus(); })) : null);
    }
    if (message.role === "notice") return h("details", { class: "wc-notice" }, h("summary", {}, message.text), h("p", {}, message.detail));
    if (message.role === "activity") return h("p", { class: "wc-activity" }, message.text);
    if (message.role === "cards") return h("div", { class: "wc-cards" }, message.ids.map(id => threadCard(project, project.threads.find(thread => thread.id === id))));
    if (message.role === "event") return h("div", { class: "wc-cards" }, threadCard(project, project.threads.find(thread => thread.id === message.id)));
    if (message.role === "suggest") return suggestions(project, message);

    const body = h("div", { class: "wc-text" }, renderMarkdown(message.text));
    nodes.set(message, body);
    const begun = Boolean(message.text);
    return h("div", { class: "wc-msg wc-answer", "data-state": message.state },
      h("h2", { class: "sr-only" }, "Answer"),
      message.state === "writing" && !begun ? h("p", { class: "wc-thinking" }, `${message.worker ?? "The worker"} is reading`) : null,
      message.agents ? agentsBlock(message.agents, message.state === "writing") : null,
      body,
      message.state === "stopped" ? h("p", { class: "wc-small" }, "You stopped this answer.") : null,
      message.state === "failed" ? h("div", { class: "wc-box", "data-tone": "bad", role: "alert" }, h("p", {}, h("strong", {}, message.error), " What it had written is kept above."),
        h("div", { class: "wc-row" }, button([icon("again"), "Retry"], () => { message.text = ""; answer(owner, message, message.retry ?? message.full); render(); }))) : null,
      message.state === "waiting" ? h("div", { class: "wc-box" }, h("p", {}, h("strong", {}, "Waiting for a free worker")), h("p", {}, "Other chats are being answered now, and this one is next. You can leave this page."),
        h("div", { class: "wc-row" }, button("Choose a worker", event => openPicker(event.currentTarget, { who: owner.who, pick: who => rechoose(owner, who) }), "", { "aria-haspopup": "dialog" }),
          button("Cancel", () => { Object.assign(message, { state: "stopped" }); render(); }, "ghost"))) : null,
      message.state === "blocked" ? blockedBox(owner, message) : null,
      ["done", "stopped", "writing", "failed"].includes(message.state) && message.worker && begun ? h("div", { class: "wc-meta" },
        h("span", {}, `${{ writing: "Being written", failed: "Started" }[message.state] ?? "Answered"} by ${message.worker} · ${message.model}`),
        message.state === "writing" ? null : h("span", { class: "wc-tools" }, iconButton("copy", "Copy answer", () => copy(message.text)),
          project || message.state === "failed" || message !== owner.messages.at(-1) ? null : iconButton("again", "Answer again", () => { message.text = ""; answer(owner, message, message.full ?? message.retry ?? NEW_ANSWER); render(); }))) : null);
  }
  function blockedBox(owner, message) {
    const choice = choiceOf(owner);
    const who = resolve(choice);
    const named = choice.level === "worker";
    return h("div", { class: "wc-box", "data-tone": "warn" },
      h("p", {}, h("strong", {}, `${(who.blocked ?? "That worker can't answer now").replace(/\.$/, "")}.`)),
      h("p", {}, message.waitingFor ? `Your message is kept and will be answered ${who.until ? `after ${who.until}` : "when it is back"}.`
        : named ? "You chose this worker, so no other one takes over. A switch goes on from this conversation." : "Wait, or choose another kind of worker."),
      h("div", { class: "wc-row" },
        message.waitingFor ? null : button(who.until ? `Wait until ${who.until}` : "Wait", () => { message.waitingFor = true; render(); }),
        button("Switch worker", event => openPicker(event.currentTarget, { who: choice, pick: next => rechoose(owner, next) }), "", { "aria-haspopup": "dialog" })));
  }
  const choiceOf = owner => PROJECTS.includes(owner) ? { level: "worker", worker: owner.worker, model: owner.model, effort: owner.effort } : owner.who;
  function rechoose(owner, who) {
    const open = owner.messages.find(message => message.state === "blocked" || message.state === "waiting");
    if (PROJECTS.includes(owner)) {
      const { blocked, until, ...next } = resolve(who);
      if (!next.worker) return toast(blocked);
      const notice = { role: "notice", text: `The coordinator is now ${next.worker}.`, detail: blocked ? `${blocked}. Your next message waits for it, or you switch again.` : "It has read this conversation, the notes and the state of every thread." };
      if (next.worker !== owner.worker) owner.messages.splice(open ? owner.messages.indexOf(open) : owner.messages.length, 0, notice);
      Object.assign(owner, { model: TYPES[workerOf(next.worker).type].models[0] }, next);
      if (open && !blocked) open.run();
      return render();
    }
    owner.who = who;
    if (open) answer(owner, open, open.full);
    render();
  }
  // One way to give a thread to somebody else, from its card and from its message box.
  function reassign(thread, who) {
    const next = resolve(who, true);
    const by = who.level === "auto" ? "auto" : "you";
    if (next.blocked) Object.assign(thread, { state: "quota", line: next.blocked, worker: next.worker ?? thread.worker, blockedUntil: next.until, waits: false, by });
    else {
      if (thread.worker && next.worker !== thread.worker) thread.messages.push({ role: "notice", text: `Now done by ${next.worker}.`, detail: "It goes on from the same branch and has read this thread." });
      Object.assign(thread, { worker: next.worker, model: next.model, effort: next.effort, by });
      if (thread.state === "quota") Object.assign(thread, { state: "working", line: "Reading the repository" });
    }
    say(next.blocked ?? `${next.worker} does this thread now`);
    render();
  }
  function editForm(owner, message) {
    const field = h("textarea", { "aria-label": "Edit message", rows: 3, value: message.draft ?? message.text, oninput: () => { message.draft = field.value; }, onkeydown: event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); save(); }
      if (event.key === "Escape") cancel();
    } });
    const cancel = () => { delete message.editing; delete message.draft; render(); };
    const save = () => {
      if (!field.value.trim()) return;
      stop(owner);
      delete message.editing;
      delete message.draft;
      message.text = field.value.trim();
      owner.messages.length = owner.messages.indexOf(message) + 1;
      answer(owner);
      render({ toEnd: true });
    };
    return h("div", { class: "wc-msg wc-edit" }, field, h("p", { class: "wc-small" }, "The answer below it is replaced."), h("div", { class: "wc-row" }, button("Send again", save, "primary"), button("Cancel", cancel, "ghost")));
  }
  function suggestions(project, message) {
    const take = items => { message.items = message.items.filter(item => !items.includes(item)); startThreads(project, items); };
    if (!message.items.length) return null;
    return h("div", { class: "wc-cards" },
      h("div", { class: "wc-suggest-head" }, h("span", {}, "Suggested threads"), message.items.length > 1 ? button("Start all", () => take([...message.items]), "primary") : null),
      message.items.map(item => h("div", { class: "wc-card wc-suggest" }, h("div", {}, h("p", { class: "wc-card-title" }, item.title), button([item.who, icon("down")], event => openPicker(event.currentTarget, { who: item.choice ?? project.who, forThread: true, pick: who => { Object.assign(item, { choice: who, who: whoLabel(who), by: who.level === "auto" ? "auto" : "you" }); render(); } }), "ghost wc-suggest-who", { "aria-haspopup": "dialog", "aria-label": `Who does ${item.title}: ${item.who}. Change` })),
        h("div", { class: "wc-row" }, button("Start", () => take([item])), button("Dismiss", () => { message.items = message.items.filter(other => other !== item); render(); }, "ghost")))));
  }
  const copy = async text => {
    try { await navigator.clipboard.writeText(text); toast("Copied"); } catch { toast("The browser did not allow copying"); }
  };

  // ---------- composer ----------
  function composer(key, owner, { placeholder, project, thread } = {}) {
    let box = drafts.get(key);
    if (!box) {
      const files = [];
      const chips = h("div", { class: "wc-files" });
      const showFiles = () => chips.replaceChildren(...files.map(file => h("span", { class: "wc-chip" }, file.src ? h("img", { src: file.src, alt: "" }) : icon("file"), h("span", {}, file.name),
        h("button", { type: "button", "aria-label": `Remove ${file.name}`, onclick: () => { files.splice(files.indexOf(file), 1); showFiles(); button2(); text.focus(); } }, icon("close")))));
      const add = list => { for (const file of list) files.push({ name: file.name, src: file.type.startsWith("image/") ? URL.createObjectURL(file) : null }); showFiles(); button2(); text.focus(); };
      const text = h("textarea", { id: "composer-text", rows: 1, placeholder, "aria-label": placeholder, "aria-describedby": "composer-hint",
        oninput: () => { grow(); button2(); },
        onpaste: event => { if (event.clipboardData.files.length) { event.preventDefault(); add(event.clipboardData.files); } },
        onkeydown: event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); } } });
      const grow = () => { text.style.height = "auto"; text.style.height = `${Math.min(text.scrollHeight, innerHeight * 0.35)}px`; };
      const picker = h("input", { type: "file", multiple: true, hidden: true, accept: "image/*,text/*,.pdf,.md,.csv,.json,.log,.ts,.tsx,.js,.py,.go,.rs,.java,.sql,.sh,.yml,.yaml,.toml", onchange: () => { add(picker.files); picker.value = ""; } });
      const who = h("button", { type: "button", class: "wc-who", "aria-haspopup": "dialog", "aria-expanded": "false" });
      const act = h("button", { type: "button", class: "wc-send" });
      const submit = () => {
        const value = text.value.trim();
        if (!value && !files.length) return;
        text.value = "";
        const sent = files.splice(0);
        showFiles();
        grow();
        box.target.send(value, sent);
      };
      act.addEventListener("click", () => { if (act.dataset.mode === "stop") box.target.stop(); else submit(); });
      // Stop shows while an answer is written, unless there is text: then Send keeps it as the next message.
      const button2 = () => {
        const mode = box.target.busy() && !text.value.trim() ? "stop" : "send";
        act.disabled = mode === "send" && !text.value.trim() && !files.length;
        if (act.dataset.mode === mode) return;
        act.dataset.mode = mode;
        act.setAttribute("aria-label", mode === "stop" ? "Stop the answer" : "Send");
        act.title = mode === "stop" ? "Stop" : "Send";
        act.replaceChildren(icon(mode));
      };
      const restore = next => {
        text.value = [next.text, text.value].filter(Boolean).join("\n\n");
        files.unshift(...next.files);
        showFiles(); requestAnimationFrame(grow);
      };
      box = { text, who, restore, refresh: button2, target: null, node: h("div", { class: "wc-composer" }, h("div", { class: "wc-next", hidden: true }), h("div", { class: "wc-field" }, chips, text,
        h("div", { class: "wc-field-row" }, iconButton("attach", "Attach images, PDF or text", () => picker.click()), picker, who, act))),
        hint: h("p", { id: "composer-hint", class: "wc-hint" }) };
      box.node.append(box.hint);
      drafts.set(key, box);
    }
    box.owner = owner;
    box.target = owner ? { busy: () => Boolean(writing(owner)), stop: () => stop(owner), send: (value, files) => send(owner, value, files) }
      : { busy: () => false, stop() {}, send: startChat };
    const chosen = thread ? { level: "worker", worker: thread.worker, model: thread.model } : project ? { level: "worker", worker: project.worker, model: project.model } : owner ? owner.who : newWho;
    const label = thread && !thread.worker ? "Auto" : whoLabel(chosen);
    box.who.replaceChildren(h("span", {}, label), icon("down"));
    box.who.setAttribute("aria-label", `${project ? "Coordinator" : thread ? "Works on this thread" : "Who answers"}: ${label}. Change`);
    box.who.onclick = () => openPicker(box.who, { who: thread && !thread.worker ? { level: "auto" } : chosen, forThread: Boolean(thread), pick: who => {
      if (thread) return reassign(thread, who);
      if (owner) return rechoose(owner, who);
      newWho = who;
      render();
    } });
    const next = box.node.firstChild;
    next.hidden = !owner?.next;
    if (owner?.next) next.replaceChildren(h("span", {}, h("strong", {}, "Next: "), owner.next.text), iconButton("close", "Remove the next message", () => { owner.next = null; render(); }));
    box.hint.textContent = thread ? "The thread reads this between two steps." : project ? "Try “remember …”, “let worker2 do …” or “use GPT for …”." : "Chat can't change repositories. Check important answers.";
    box.refresh();
    return box;
  }
  function startChat(text, files) {
    const title = (text || files[0].name).split(/\n|[.?!](?:\s|$)/)[0];
    const chat = { id: `c${uid++}`, title: title.length > 60 ? `${title.slice(0, 59).trim()}…` : title, when: "Today", who: newWho, worker: null, model: null, messages: [] };
    CHATS.unshift(chat);
    newWho = { level: "auto" };
    location.hash = link("chat", chat.id);
    send(chat, text, files);
  }

  // ---------- the worker picker ----------
  let picker = null;
  function openPicker(anchor, { who, forThread = false, pick }) {
    closePicker();
    const box = $("picker");
    let choice = { ...who };
    let query = "";
    let active = 0;
    let options = [];
    const list = h("div", { id: "picker-list", role: "listbox", "aria-label": "Workers", class: "wc-list" });
    const field = h("input", { type: "text", role: "combobox", "aria-expanded": "true", "aria-controls": "picker-list", "aria-autocomplete": "list", "aria-label": "Find a worker", placeholder: "Find a worker", autocomplete: "off", spellcheck: "false",
      oninput: () => { query = field.value.trim().toLowerCase(); active = 0; draw(); } });
    const same = option => option.level === choice.level && option.type === choice.type && option.worker === choice.worker;
    const keep = option => {
      const next = { level: option.level, type: option.type, worker: option.worker };
      if (choice.model && modelsFor(next).includes(choice.model)) next.model = choice.model;
      if (choice.effort && effortsFor(next).includes(choice.effort)) next.effort = choice.effort;
      return next;
    };
    const choose = option => { picker.dirty = false; closePicker(true); pick(keep(option)); };
    const describe = (type) => { const w = best(type, forThread); return w ? `Now ${w.id}` : "None can work now"; };
    function optionNode(option, kids, cls) {
      const n = options.push(option) - 1;
      return h("div", { id: `picker-${n}`, role: "option", class: cls, "aria-selected": String(same(option)), "data-active": n === active ? "" : null,
        onclick: () => choose(option), onpointermove: () => { if (active !== n) { active = n; mark(); } } }, kids);
    }
    function mark() {
      for (const node of list.querySelectorAll("[role=option]")) node.toggleAttribute("data-active", node.id === `picker-${active}`);
      field.setAttribute("aria-activedescendant", options.length ? `picker-${active}` : "");
    }
    function draw() {
      options = [];
      const match = text => !query || text.toLowerCase().includes(query);
      const tops = [["auto", null, "Auto", describe(null)], ...Object.entries(TYPES).map(([type, info]) => ["type", type, info.label, describe(type)])].filter(([, , name]) => match(name));
      const parts = tops.length ? [h("div", { role: "group", "aria-label": "Let the system pick", class: "wc-tops" }, tops.map(([level, type, name, line]) =>
        optionNode(type ? { level, type } : { level }, [h("span", { class: "wc-opt-name" }, name), h("span", { class: "wc-opt-state" }, line)], "wc-top-option")))] : [];
      for (const [type, info] of Object.entries(TYPES)) {
        const rows = WORKERS.filter(worker => worker.type === type && match(`${worker.id} ${info.label} ${stateText(worker, forThread)}`));
        if (rows.length) parts.push(h("div", { role: "group", "aria-label": info.label }, h("p", { class: "wc-group", "aria-hidden": "true" }, h("span", {}, info.label), type === "gemini" ? h("span", {}, "only when you choose it, no subagents") : h("span", {}, "quota left")),
          rows.map(worker => optionNode({ level: "worker", worker: worker.id }, [h("span", { class: "wc-state-dot", "data-state": worker.state, "aria-hidden": "true" }),
            h("span", { class: "wc-opt-name" }, worker.id), h("span", { class: "wc-opt-state" }, stateText(worker, forThread)),
            h("span", { class: "wc-left", "data-low": worker.left <= 15 ? "" : null }, worker.state === "offline" ? "" : `${worker.left}%`, h("span", { class: "sr-only" }, " quota left"))], "wc-option"))));
      }
      list.replaceChildren(...(parts.length ? parts : [h("p", { class: "wc-none" }, `No worker matches “${field.value}”.`)]));
      mark();
    }
    const select = (label, values, value, change) => h("label", { class: "wc-pick-field" }, label, h("select", { onchange: event => change(event.target.value), value: null }, values.map(text => h("option", { value: text, selected: text === value }, text))));
    const first = forThread ? "Best for the task" : "Default";
    const foot = h("div", { class: "wc-pick-foot" }, select("Model", [first, ...modelsFor(who)], who.model ?? first, value => { choice.model = value === first ? undefined : value; commit(); }),
      select("Effort", ["Default", ...effortsFor(who)], who.effort ?? "Default", value => { choice.effort = value === "Default" ? undefined : value; commit(); }));
    const commit = () => { picker.dirty = true; };
    field.addEventListener("keydown", event => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (step) { event.preventDefault(); if (options.length) { active = (active + step + options.length) % options.length; mark(); $(`picker-${active}`).scrollIntoView({ block: "nearest" }); } }
      else if (event.key === "Enter" && options[active]) { event.preventDefault(); choose(options[active]); }
    });
    box.onkeydown = event => {
      if (event.key === "Escape") { event.preventDefault(); closePicker(true); }
      if (event.key === "Tab") { // the picker is modal while it is open
        const stops = [...box.querySelectorAll("input,select,button")];
        const at = stops.indexOf(document.activeElement);
        event.preventDefault();
        stops[(at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
      }
    };
    draw();
    active = Math.max(0, options.findIndex(same));
    draw();
    box.replaceChildren(h("div", { class: "wc-pick-head" }, h("h2", {}, forThread ? "Who does this thread" : "Who answers"), iconButton("close", "Close", () => closePicker(true))), field, list, foot);
    picker = { anchor, dirty: false, apply: () => pick({ ...choice }) };
    box.hidden = false;
    $("scrim").hidden = !phone.matches;
    $("scrim").dataset.for = "picker";
    anchor.setAttribute("aria-expanded", "true");
    placePicker();
    $(`picker-${active}`)?.scrollIntoView({ block: "nearest" });
    field.focus({ preventScroll: true });
  }
  function placePicker() {
    const box = $("picker");
    box.removeAttribute("style");
    if (phone.matches) return;
    const at = picker.anchor.getBoundingClientRect();
    const above = at.top > innerHeight - at.bottom;
    box.style.maxHeight = `${Math.min(860, (above ? at.top : innerHeight - at.bottom) - 20)}px`;
    box.style[above ? "bottom" : "top"] = `${above ? innerHeight - at.top + 8 : at.bottom + 8}px`;
    box.style.left = `${Math.max(12, Math.min(at.left, innerWidth - box.offsetWidth - 12))}px`;
  }
  function closePicker(focus) {
    if (!picker) return;
    const { anchor, apply, dirty } = picker;
    $("picker").hidden = true;
    $("scrim").hidden = true;
    anchor.setAttribute("aria-expanded", "false");
    picker = null;
    if (dirty) apply(); // a changed model or effort counts even when no row was chosen
    if (focus && anchor.isConnected) anchor.focus();
  }

  // ---------- sidebar ----------
  let filter = "";
  let menuFor = null;
  let renaming = null;
  function drawSide() {
    const list = h("div", { class: "wc-side-list" });
    const fill = () => {
      const match = item => !filter || item.title.toLowerCase().includes(filter) || item.messages.some(message => message.text?.toLowerCase().includes(filter));
      const projects = PROJECTS.filter(match);
      const chats = CHATS.filter(match);
      const groups = [...new Set(chats.map(chat => chat.when))];
      list.replaceChildren(
        h("div", { class: "wc-side-head" }, h("h2", {}, "Projects"), iconButton("plus", "New project", newProject)),
        h("ul", {}, projects.map(project => h("li", {}, h("a", { class: "wc-item", href: link("project", project.id), "aria-current": route.project === project ? "page" : null },
          icon("folder"), h("span", { class: "wc-item-title" }, project.title), waitingCount(project) ? h("span", { class: "badge", "aria-label": `${waitingCount(project)} waiting on you` }, waitingCount(project)) : null)))),
        ...groups.map(group => h("section", {}, h("h2", { class: "wc-day" }, group), h("ul", {}, chats.filter(chat => chat.when === group).map(chatItem)))),
        ...(projects.length || chats.length ? [] : [h("p", { class: "wc-none" }, "Nothing found. Search looks at titles and messages.")]));
    };
    const chatItem = chat => {
      if (renaming === chat) return h("li", {}, renameField(chat));
      const last = chat.messages.at(-1)?.state;
      const mark = { writing: ["Writing", "info"], failed: ["Failed", "bad"], waiting: ["Waiting", ""], blocked: ["Needs you", "warn"] }[last];
      return h("li", { class: "wc-item-row" }, h("a", { class: "wc-item", href: link("chat", chat.id), "aria-current": route.chat === chat ? "page" : null },
        h("span", { class: "wc-item-title" }, chat.title), mark ? h("span", { class: "wc-mark", "data-tone": mark[1] }, mark[0]) : null),
      h("button", { type: "button", class: "wc-more", "aria-label": `Rename or delete ${chat.title}`, "aria-haspopup": "menu", "aria-expanded": String(menuFor === chat), onclick: () => { menuFor = menuFor === chat ? null : chat; fill(); list.querySelector(".radio-menu button")?.focus(); } }, icon("more")),
      menuFor === chat ? h("div", { class: "radio-menu wc-menu", role: "menu", onkeydown: event => {
        const items = [...event.currentTarget.children];
        if (event.key === "Escape") { event.stopPropagation(); menuFor = null; fill(); [...list.querySelectorAll(".wc-more")].find(node => node.getAttribute("aria-label").endsWith(` ${chat.title}`))?.focus(); }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); items[(items.indexOf(document.activeElement) + 1) % items.length].focus(); }
      } },
        h("button", { type: "button", role: "menuitem", class: "radio-menu-item", onclick: () => { menuFor = null; renaming = chat; fill(); list.querySelector("input").select(); } }, icon("edit"), "Rename"),
        h("button", { type: "button", role: "menuitem", class: "radio-menu-item wc-danger", onclick: () => remove(chat) }, icon("trash"), "Delete")) : null);
    };
    const renameField = chat => h("input", { type: "text", class: "wc-rename", "aria-label": "Chat title", maxlength: "80", value: chat.title,
      onblur: event => { if (renaming) { chat.title = event.target.value.trim() || chat.title; renaming = null; render(); } },
      onkeydown: event => { if (event.key === "Enter") event.target.blur(); if (event.key === "Escape") { event.stopPropagation(); renaming = null; fill(); } } });
    const remove = chat => {
      const at = CHATS.indexOf(chat);
      CHATS.splice(at, 1);
      menuFor = null;
      if (route.chat === chat) go("#new"); else render();
      toast("Chat deleted.", { label: "Undo", run: () => { CHATS.splice(at, 0, chat); render(); } });
    };
    fill();
    const old = $("side").querySelector(".wc-side-list");
    const scroll = old?.scrollTop ?? 0;
    if (old) old.replaceWith(list);
    else $("side").append(h("div", { class: "wc-side-top" }, h("a", { class: "button wc-new", href: "#new", onclick: event => { event.preventDefault(); go("#new"); drawer(false); drafts.get("new")?.text.focus(); } }, icon("edit"), "New chat"),
      h("label", { class: "wc-search" }, icon("search"), h("span", { class: "sr-only" }, "Search chats and projects"), h("input", { type: "search", placeholder: "Search", oninput: event => { filter = event.target.value.trim().toLowerCase(); drawSide(); } }))), list);
    list.scrollTop = scroll;
  }
  function drawer(open) {
    $("shell").toggleAttribute("data-drawer", open);
    $("scrim").hidden = !open;
    $("scrim").dataset.for = "drawer";
    $("side").inert = phone.matches && !open;
    $("main").inert = phone.matches && open;
    if (open) $("side").querySelector("a").focus();
  }

  // ---------- project pane ----------
  function drawPane() {
    const { project, view } = route;
    const pane = $("pane");
    pane.hidden = !project;
    if (!project) return;
    const tab = view === "context" ? "context" : view === "overview" ? "threads" : pane.dataset.tab ?? "threads";
    pane.dataset.tab = tab;
    const tabLink = (name, text, hash) => h("a", { href: hash, "aria-current": tab === name ? "true" : null }, text);
    const scroll = pane.scrollTop;
    pane.replaceChildren(h("nav", { class: "tabs wc-pane-tabs", "aria-label": "Overview" }, h("a", { class: "wc-from-pane", href: link("project", project.id) }, icon("back"), "Conversation"), tabLink("threads", "Threads", link("project", project.id, "overview")), tabLink("context", "Context", link("project", project.id, "context"))),
      tab === "threads" ? threadsTab(project) : contextTab(project));
    pane.scrollTop = scroll;
  }
  function threadsTab(project) {
    if (!project.threads.length) return h("p", { class: "wc-none" }, "No threads yet. Describe some work in the conversation, and it appears here.");
    return h("div", {}, GROUPS.map(([name, states]) => {
      const rows = project.threads.filter(thread => states.includes(groupState(thread)));
      return rows.length ? h("section", { class: "wc-pane-group" }, h("h2", {}, name, h("span", {}, rows.length)), rows.map(thread => h("div", { class: "wc-row-thread", "data-current": route.thread === thread ? "" : null },
        h("a", { href: link("project", project.id, "thread", thread.id), "aria-current": route.thread === thread ? "page" : null }, thread.title),
        thread.state === "question" ? null : h("p", { "data-tone": thread.state === "failed" ? "bad" : null }, thread.line),
        states.includes("question") || thread.state === "review" ? actionsFor(project, thread) : null,
        h("p", { class: "wc-card-who" }, threadWho(thread))))) : null;
    }));
  }
  function contextTab(project) {
    const part = (title, ...kids) => h("section", { class: "wc-pane-group" }, h("h2", {}, title), ...kids);
    const files = (items, empty) => items.length ? h("ul", { class: "wc-plain" }, items.map(file => h("li", {}, h("span", {}, file.name), h("span", { class: "wc-card-who" }, [file.size, project.threads.find(t => t.id === file.thread)?.title].filter(Boolean).join(" · "))))) : h("p", { class: "wc-card-who" }, empty);
    const add = h("input", { type: "text", maxlength: "2000", "aria-label": "New note", placeholder: "Add a note", value: project.noteDraft ?? "", oninput: () => { project.noteDraft = add.value; } });
    return h("div", {},
      part("Instructions", h("textarea", { class: "wc-instructions", rows: 7, maxlength: "16000", "aria-label": "Instructions", value: project.instructions, onchange: event => { project.instructions = event.target.value; toast("Instructions saved. New threads use them."); } })),
      part("Notes", h("ul", { class: "wc-plain" }, project.notes.map(note => h("li", { class: "wc-note" }, h("span", {}, note.title), h("span", { class: "wc-card-who" }, note.by), iconButton("trash", `Delete note: ${note.title}`, () => { project.notes = project.notes.filter(other => other !== note); render(); })))),
        h("form", { class: "wc-add", onsubmit: event => { event.preventDefault(); if (add.value.trim()) { project.notes.push({ id: uid++, title: add.value.trim(), by: "You, today" }); add.value = project.noteDraft = ""; add.focus(); render(); } } }, add, h("button", { class: "button small", type: "submit" }, "Add")),
        h("p", { class: "wc-card-who" }, "Every new thread reads these. Never put passwords or keys here.")),
      part("Repositories", h("ul", { class: "wc-plain" }, project.repos.map(repo => h("li", {}, h("span", {}, repo.name), h("span", { class: "wc-card-who" }, `Threads work on their own branch. ${repo.branch} needs your approval.`)))),
        h("p", { class: "wc-card-who" }, "Claude threads are locked to this. For GPT and Gemini it is an instruction only.")),
      part("Files", files(project.files, "No files yet.")),
      part("Files from threads", files(project.made, "Threads have not made files yet.")),
      part("Threads", h("label", { class: "wc-setting" }, "Starting threads", h("select", { onchange: event => { project.startMode = event.target.value; } }, START_MODES.map(text => h("option", { selected: project.startMode === text }, text)))),
        h("div", { class: "wc-setting" }, h("span", {}, "Who does them"), button([whoLabel(project.who), icon("down")], event => openPicker(event.currentTarget, { who: project.who, forThread: true, pick: who => { project.who = who; render(); } }), "", { "aria-haspopup": "dialog", "aria-label": `Who does threads: ${whoLabel(project.who)}. Change` })),
        h("label", { class: "wc-setting" }, "At the same time", h("select", { onchange: event => { project.limit = Number(event.target.value); } }, [1, 2, 3, 4, 5, 6].map(n => h("option", { selected: project.limit === n }, String(n)))))),
      part("Usage, last 7 days", h("table", { class: "wc-usage" }, h("tbody", {}, project.usage.map(([name, tokens]) => h("tr", {}, h("th", { scope: "row" }, name), h("td", {}, `${tokens} tokens`)))))));
  }

  // ---------- main column ----------
  function drawMain({ toEnd } = {}) {
    const main = $("main");
    const { page, chat, project, thread } = route;
    const old = $("log");
    const sameView = old && main.dataset.view === (thread ? `${project.id}/${thread.id}` : project?.id ?? chat?.id ?? "new");
    const keepAt = sameView && !toEnd && !nearEnd(old) ? old.scrollTop : null;
    main.dataset.view = thread ? `${project.id}/${thread.id}` : project?.id ?? chat?.id ?? "new";
    const focused = document.activeElement;

    let head = null;
    let inside;
    let box;
    if (page === "new") {
      const pick = resolve(newWho);
      box = composer("new", null, { placeholder: "Ask anything" });
      inside = h("div", { class: "wc-empty" }, h("h1", {}, "What can we help with?"),
        h("p", {}, pick.blocked ? `${pick.blocked.replace(/\.$/, "")}. You can wait or choose another worker after you send.` : newWho.level === "worker" ? `${pick.worker} answers, as you chose.` : `${pick.worker} answers. It has the most quota left${newWho.level === "type" ? ` of the ${TYPES[newWho.type].label} workers` : ""}.`),
        h("p", { class: "wc-card-who" }, "For work on code, ", h("button", { type: "button", class: "wc-link", onclick: newProject }, "start a project"), ". A chat answers, reads the web and your files, and changes nothing."));
    } else if (chat) {
      box = composer(`chat/${chat.id}`, chat, { placeholder: "Write a message" });
      head = h("header", { class: "wc-head" }, h("h1", {}, chat.title));
      inside = log(chat);
    } else if (thread) {
      box = composer(`thread/${thread.id}`, thread, { placeholder: "Write to this thread", thread });
      const active = ["working", "question"].includes(thread.state);
      head = h("header", { class: "wc-head" }, h("a", { class: "wc-crumb", href: link("project", project.id) }, icon("back"), project.title), h("h1", {}, thread.title), statePill(thread),
        active ? button([icon("stop"), "Stop"], () => { const running = writing(thread); if (running) finish(running, thread, "stopped"); for (const agent of thread.agents ?? []) if (agent.state === "running") Object.assign(agent, { state: "stopped", line: "Stopped with the thread" }); Object.assign(thread, { state: "stopped", line: "You stopped it. Its branch is kept.", queued: false, question: null }); render(); }, "wc-stop-thread") : null);
      inside = h("div", { class: "wc-column" },
        h("p", { class: "wc-facts" }, [threadWho(thread, false), thread.effort && `${thread.effort} effort`, thread.branch, thread.worker && workerOf(thread.worker).type !== "claude" ? "Limits by instruction" : null, thread.tokens !== "0" ? `${thread.tokens} tokens` : null, thread.time].filter(Boolean).map(text => h("span", {}, text))),
        h("details", { class: "wc-brief" }, h("summary", {}, "What the coordinator asked for"), h("p", {}, thread.brief)),
        thread.messages.map(message => messageNode(thread, message, false, project)),
        thread.agents ? agentsBlock(thread.agents, true) : null,
        ["working", "idle", "stopped", "resolved"].includes(thread.state) ? h("p", { class: "wc-progress", "data-state": thread.queued ? "queued" : thread.state }, thread.line)
          : h("div", { class: "wc-box", "data-tone": thread.state === "failed" ? "bad" : thread.state === "review" ? "ok" : "warn" }, thread.state === "question" ? null : h("p", {}, h("strong", {}, thread.line)), actionsFor(project, thread)));
    } else {
      box = composer(`project/${project.id}`, project, { placeholder: "Describe work, or ask about the project", project });
      head = h("header", { class: "wc-head" }, h("h1", {}, project.title), h("span", { class: "wc-card-who" }, `Coordinator: ${project.worker}`), h("a", { class: "button small wc-to-pane", href: link("project", project.id, "overview") }, "Overview", waitingCount(project) ? h("span", { class: "badge", "aria-label": `${waitingCount(project)} waiting on you` }, waitingCount(project)) : null));
      inside = log(project, project);
    }
    const scroller = h("div", { id: "log", class: "wc-log", tabindex: "-1" }, inside);
    const jump = h("button", { type: "button", class: "button wc-icon wc-jump", "aria-label": "Go to the latest message", hidden: true, onclick: () => { scroller.scrollTop = scroller.scrollHeight; } }, icon("end"));
    scroller.addEventListener("scroll", () => { jump.hidden = nearEnd(scroller); });
    main.replaceChildren(...[head, h("div", { class: "wc-log-wrap" }, scroller, jump), box.node].filter(Boolean));
    gutter();
    scroller.scrollTop = keepAt ?? (page === "new" ? 0 : scroller.scrollHeight);
    for (const image of scroller.querySelectorAll("img")) if (!image.complete && keepAt == null) image.addEventListener("load", () => { scroller.scrollTop = scroller.scrollHeight; });
    jump.hidden = nearEnd(scroller);
    if (focused === box.text) box.text.focus({ preventScroll: true });
  }
  const gutter = () => { const scroller = $("log"); if (scroller) $("main").style.setProperty("--wc-sb", `${scroller.offsetWidth - scroller.clientWidth}px`); };
  window.addEventListener("resize", gutter);
  function log(owner, project) {
    const lastUser = owner.messages.findLast(message => message.role === "user");
    return h("div", { class: "wc-column" }, owner.messages.map(message => messageNode(owner, message, message === lastUser, project)));
  }
  function drawBar() {
    const { page, chat, project, thread, view } = route;
    const inside = project && (thread || view !== "talk");
    const lead = $("bar-lead");
    lead.replaceChildren(icon(inside ? "back" : "menu"));
    lead.setAttribute("aria-label", inside ? `Back to ${project.title}` : "Chats and projects");
    lead.onclick = inside ? () => go(link("project", project.id)) : () => drawer(true);
    $("bar-title").textContent = thread?.title ?? (inside ? (view === "context" ? "Context" : "Overview") : project?.title ?? chat?.title ?? "New chat");
    const active = thread && ["working", "question"].includes(thread.state);
    $("bar-actions").replaceChildren(...(project && !inside ? [h("a", { class: "button small", href: link("project", project.id, "overview") }, "Overview", waitingCount(project) ? h("span", { class: "badge", "aria-label": `${waitingCount(project)} waiting on you` }, waitingCount(project)) : null)]
      : active ? [button("Stop", () => document.querySelector(".wc-stop-thread").click())] : !project && page !== "new" ? [iconButton("plus", "New chat", () => go("#new"))] : []));
    document.title = `${$("bar-title").textContent} · Ticket broker (prototype)`;
  }
  function render(options) {
    route = readRoute();
    $("shell").dataset.page = route.page;
    $("shell").dataset.view = route.view ?? "";
    const waiting = route.chat?.messages.find(message => message.state === "writing" && message.from != null && !streams.has(message));
    if (waiting) write(waiting, waiting.full, { owner: route.chat, from: waiting.from });
    const was = document.activeElement;
    if (!renaming) drawSide();
    drawPane(); drawMain(options); drawBar();
    // Everything is redrawn, also when an answer ends by itself: put focus and half-typed text back.
    if (was === document.activeElement || $("dialog").open) return;
    if (was.isConnected) return was.focus({ preventScroll: true }); // moved, not redrawn
    if (was.id === "composer-text") return $("composer-text").focus({ preventScroll: true });
    const label = was.getAttribute("aria-label");
    const twin = label && [...document.querySelectorAll(was.tagName)].find(node => node.getAttribute("aria-label") === label);
    if (twin?.matches("input, textarea")) twin.value = was.value;
    (twin || $("log")).focus({ preventScroll: true });
  }

  // ---------- new project ----------
  function newProject() {
    const box = $("dialog");
    const files = [];
    const names = h("span", { class: "wc-card-who" }, "No files yet");
    const input = h("input", { type: "file", multiple: true, class: "sr-only", id: "np-files", onchange: () => { files.push(...[...input.files].map(file => ({ name: file.name, size: `${Math.max(1, Math.round(file.size / 1024))} KB` }))); names.textContent = files.map(file => file.name).join(", "); } });
    const name = h("input", { id: "np-name", type: "text", required: true, maxlength: "80", autocomplete: "off" });
    const text = h("textarea", { id: "np-text", rows: 4, maxlength: "16000", placeholder: "What is it, who uses it, and what must never happen?" });
    const repos = ["clinic/booking-site", "clinic/booking-api", "clinic/labels", "clinic/handbook"].map(repo => h("label", { class: "wc-check" }, h("input", { type: "checkbox", value: repo }), repo));
    const who = h("select", { id: "np-who" }, h("option", { value: "auto" }, "Auto (Claude or GPT)"), h("optgroup", { label: "A type" }, Object.entries(TYPES).map(([type, info]) => h("option", { value: `type:${type}` }, info.label))),
      h("optgroup", { label: "One worker" }, WORKERS.map(worker => h("option", { value: `worker:${worker.id}` }, `${worker.id} (${stateText(worker, true)})`))));
    const create = event => {
      event.preventDefault();
      const [level, value] = who.value.split(":");
      const project = { id: `p${uid++}`, title: name.value.trim(), who: { level, [level]: value }, startMode: START_MODES[0], limit: 3, worker: best(null).id, model: "Opus 5.6", effort: "Medium", instructions: text.value.trim(), notes: [],
        repos: repos.filter(label => label.firstChild.checked).map(label => ({ name: label.textContent, branch: "main" })), files, made: [], usage: [["Coordinator", "0"]], threads: [],
        messages: [{ role: "assistant", text: "The project is ready. Tell me what to do first. I answer short questions myself and turn work into threads.", worker: best(null).id, model: "Opus 5.6", state: "done" }] };
      if (!project.title) return name.focus();
      PROJECTS.unshift(project);
      box.close();
      go(link("project", project.id));
    };
    box.replaceChildren(h("form", { onsubmit: create }, h("h2", { id: "dialog-title" }, "New project"),
      h("label", { for: "np-name" }, "Name"), name,
      h("label", { for: "np-text" }, "Instructions"), text,
      h("fieldset", { class: "wc-set" }, h("legend", {}, "Repositories"), h("div", { class: "wc-checks" }, repos), h("p", { class: "wc-card-who" }, "Threads change only these, each on its own branch. Claude threads are locked to this. For GPT and Gemini it is an instruction only.")),
      h("span", { class: "wc-label" }, "Files"), h("div", { class: "wc-row" }, input, h("label", { class: "button small", for: "np-files" }, icon("attach"), "Add files"), names),
      h("label", { for: "np-who" }, "Who does the threads"), who,
      h("p", { class: "wc-card-who" }, "Every thread reads the instructions and files. Never put passwords or keys in them."),
      h("div", { class: "dialog-actions" }, h("button", { type: "button", class: "button", onclick: () => box.close() }, "Cancel"), h("button", { type: "submit", class: "button primary" }, "Create project"))));
    drawer(false);
    box.showModal();
    name.focus();
  }

  // ---------- theme, and the page's own listeners ----------
  const THEMES = [["light", "Light", "sun"], ["dark", "Dark", "moon"], ["system", "System", "system"]];
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const theme = () => { try { return localStorage.getItem("tc-theme") ?? "light"; } catch { return "light"; } };
  let chosenTheme = theme();
  function drawTheme() {
    document.documentElement.dataset.theme = chosenTheme === "dark" || (chosenTheme === "system" && dark.matches) ? "dark" : "light";
    const [, name, glyph] = THEMES.find(([id]) => id === chosenTheme) ?? THEMES[0];
    $("theme").replaceChildren(icon(glyph));
    $("theme").setAttribute("aria-label", `Theme: ${name}`);
    $("theme-menu").replaceChildren(...THEMES.map(([id, label, glyph]) => h("button", { type: "button", role: "menuitemradio", class: "radio-menu-item", "aria-checked": String(id === chosenTheme), onclick: () => {
      chosenTheme = id;
      try { localStorage.setItem("tc-theme", id); } catch { /* storage blocked: this page only */ }
      themeMenu(false); drawTheme(); $("theme").focus();
    } }, icon(glyph), label, h("span", { class: "menu-check", "aria-hidden": "true" }, "✓"))));
  }
  const themeMenu = open => { $("theme-menu").hidden = !open; $("theme").setAttribute("aria-expanded", String(open)); if (open) $("theme-menu").querySelector("[aria-checked=true]").focus(); };
  // The page uses the address for its routes, so the skip link moves focus itself.
  document.querySelector(".skip").addEventListener("click", event => { event.preventDefault(); $("composer-text").focus(); });
  $("theme").addEventListener("click", () => themeMenu($("theme-menu").hidden));
  $("theme-menu").addEventListener("keydown", event => {
    const items = [...$("theme-menu").children];
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) { event.preventDefault(); items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus(); }
    if (event.key === "Escape") { themeMenu(false); $("theme").focus(); }
  });
  dark.addEventListener("change", drawTheme);

  document.addEventListener("click", event => {
    const copyButton = event.target.closest("[data-copy]");
    if (copyButton) return void copy(copyButton.dataset.copy);
    if (event.target.closest("[data-dead]")) { event.preventDefault(); return toast("This tab is not part of the prototype."); }
    if (event.target.closest(".wc-side a")) drawer(false);
  });
  document.addEventListener("pointerdown", event => {
    if (picker && !$("picker").contains(event.target) && !picker.anchor.contains(event.target)) closePicker();
    if (!event.target.closest(".wc-theme")) themeMenu(false);
    if (menuFor && !event.target.closest(".wc-item-row")) { menuFor = null; drawSide(); }
  });
  $("scrim").addEventListener("click", () => { if ($("scrim").dataset.for === "drawer") drawer(false); });
  document.addEventListener("keydown", event => { if (event.key === "Escape" && $("shell").hasAttribute("data-drawer")) { drawer(false); $("bar-lead").focus(); } });
  addEventListener("hashchange", () => { closePicker(); render(); });
  addEventListener("resize", () => { if (picker) placePicker(); });
  phone.addEventListener("change", () => { closePicker(); drawer(false); });
  drawTheme();
  render();
  drawer(false);
  if (!phone.matches) drafts.get("new")?.text.focus();
})();
