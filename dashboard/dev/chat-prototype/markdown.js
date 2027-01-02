// A small markdown renderer that builds DOM nodes and never sets innerHTML, so text from a model
// cannot become markup. Covers what answers use: headings, lists, tables, code, quotes, links, images.
(() => {
  const el = (tag, attrs = {}, ...kids) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) if (value != null) node.setAttribute(key, value);
    node.append(...kids.filter(kid => kid != null));
    return node;
  };
  const INLINE = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)/g;
  function inline(text) {
    const out = [];
    let at = 0;
    for (const m of text.matchAll(INLINE)) {
      if (m.index > at) out.push(text.slice(at, m.index));
      if (m[1] != null) out.push(el("code", {}, m[1]));
      else if (m[2] != null) out.push(el("strong", {}, ...inline(m[2])));
      else if (m[3] != null) out.push(el("em", {}, ...inline(m[3])));
      else if (m[5] != null) out.push(/^\w[\w-]*(?:[./][\w-]+)*$/.test(m[5]) ? el("img", { src: m[5], alt: m[4], loading: "lazy" }) : m[4]);
      else if (/^https?:\/\//.test(m[7])) out.push(el("a", { href: m[7], target: "_blank", rel: "noreferrer noopener" }, m[6]));
      else out.push(m[6]);
      at = m.index + m[0].length;
    }
    if (at < text.length) out.push(text.slice(at));
    return out;
  }
  const row = line => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());

  function code(lang, text) {
    const button = el("button", { class: "wc-copy", type: "button", "data-copy": text, "aria-label": `Copy ${lang || "code"}` }, "Copy");
    return el("figure", { class: "wc-code" }, el("figcaption", {}, el("span", {}, lang || "text"), button),
      el("pre", { tabindex: "0", "aria-label": `${lang || "text"} code` }, el("code", {}, text)));
  }

  window.renderMarkdown = source => {
    const root = document.createDocumentFragment();
    const lines = source.split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^```(\w*)/.exec(line);
      if (fence) {
        const body = [];
        for (i++; i < lines.length && !lines[i].startsWith("```"); i++) body.push(lines[i]);
        i++;
        root.append(code(fence[1], body.join("\n")));
      } else if (/^\|/.test(line) && /^\|[\s:|-]+$/.test(lines[i + 1] ?? "")) {
        const head = row(line);
        const right = row(lines[i + 1]).map(cell => /-:$/.test(cell));
        const body = [];
        for (i += 2; i < lines.length && /^\|/.test(lines[i]); i++) body.push(row(lines[i]));
        const cell = (tag, text, n) => el(tag, { class: right[n] ? "num" : null, scope: tag === "th" ? "col" : null }, ...inline(text));
        root.append(el("div", { class: "wc-table", tabindex: "0", role: "region", "aria-label": "Table" }, el("table", {},
          el("thead", {}, el("tr", {}, ...head.map((text, n) => cell("th", text, n)))),
          el("tbody", {}, ...body.map(cells => el("tr", {}, ...cells.map((text, n) => cell("td", text, n))))))));
      } else if (/^#{1,4} /.test(line)) {
        root.append(el("h3", {}, ...inline(line.replace(/^#+ /, ""))));
        i++;
      } else if (/^(-|\d+\.) /.test(line)) {
        const list = el(/^-/.test(line) ? "ul" : "ol");
        const mark = /^-/.test(line) ? /^- / : /^\d+\. /;
        for (; i < lines.length && mark.test(lines[i]); i++) list.append(el("li", {}, ...inline(lines[i].replace(mark, ""))));
        root.append(list);
      } else if (/^> /.test(line)) {
        const quote = [];
        for (; i < lines.length && /^> /.test(lines[i]); i++) quote.push(lines[i].slice(2));
        root.append(el("blockquote", {}, ...inline(quote.join(" "))));
      } else if (!line.trim()) i++;
      else {
        const text = [];
        for (; i < lines.length && lines[i].trim() && !/^(```|\||#{1,4} |- |\d+\. |> )/.test(lines[i]); i++) text.push(lines[i]);
        if (!text.length) text.push(lines[i++]);
        root.append(el("p", {}, ...inline(text.join(" "))));
      }
    }
    return root;
  };
})();
