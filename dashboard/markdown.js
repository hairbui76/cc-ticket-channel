// A small Markdown renderer for results: it builds elements with h() and sets text only as text, so
// a worker's output cannot become markup. Headings, lists, tables, code, quotes and http(s) links.

const INLINE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\s][^*\n]*)\*|\[([^\[\]\n]+)\]\(([^()\s]+)\)|(https?:\/\/[^\s<>()\[\]"'`]+[^\s<>()\[\]"'`.,;:!?])/g;
const ITEM = /^(\s*)([-*+]|\d{1,4}[.)])\s+(.*)$/;
const BLOCK = /^(?:```|~~~|\||#{1,6} |>|\s*(?:[-*+]|\d{1,4}[.)])\s)/;

export function markdown(h, source) {
  const link = (href, text) => h("a", { href, target: "_blank", rel: "noreferrer noopener", text });
  function inline(text) {
    const out = [];
    let from = 0;
    for (const m of text.matchAll(INLINE)) {
      if (m.index > from) out.push(text.slice(from, m.index));
      if (m[1] != null) out.push(h("code", { text: m[1] }));
      else if (m[2] != null) out.push(h("strong", {}, inline(m[2])));
      else if (m[3] != null) out.push(h("em", {}, inline(m[3])));
      else if (m[6] != null) out.push(link(m[6], m[6]));
      else out.push(/^https?:\/\//i.test(m[5]) ? link(m[5], m[4]) : `${m[4]} (${m[5]})`);
      from = m.index + m[0].length;
    }
    if (from < text.length) out.push(text.slice(from));
    return out;
  }
  const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());

  const lines = String(source ?? "").replace(/\r\n?|[\u2028\u2029]/g, "\n").split("\n");
  const out = [];
  let i = 0;
  /** Items at this indent or deeper; a deeper one opens a list inside the item above it. */
  function list(indent) {
    const ordered = /\d/.test(ITEM.exec(lines[i])[2]);
    const items = [];
    for (let m; i < lines.length && (m = ITEM.exec(lines[i]));) {
      const depth = m[1].length;
      if (depth < indent || (depth < indent + 2 && /\d/.test(m[2]) !== ordered)) break;
      if (depth >= indent + 2 && items.length && depth <= 24) { items.at(-1).append(list(depth)); continue; }
      const text = [m[3]];
      for (i++; i < lines.length && /^\s{2,}\S/.test(lines[i]) && !ITEM.test(lines[i]); i++) text.push(lines[i].trim());
      items.push(h("li", {}, inline(text.join("\n"))));
    }
    return h(ordered ? "ol" : "ul", {}, items);
  }

  while (i < lines.length) {
    const line = lines[i];
    const fence = /^(```|~~~)/.exec(line);
    if (fence) {
      const code = [];
      for (i++; i < lines.length && !lines[i].startsWith(fence[1]); i++) code.push(lines[i]);
      i++;
      out.push(h("pre", { class: "box", tabindex: "0" }, h("code", { text: code.join("\n") })));
    } else if (line.startsWith("|") && /^\|[\s:|-]+$/.test(lines[i + 1] ?? "")) {
      const head = cells(line);
      const body = [];
      for (i += 2; i < lines.length && lines[i].startsWith("|"); i++) body.push(cells(lines[i]));
      out.push(h("div", { class: "md-table", tabindex: "0", role: "region", "aria-label": "Table" }, h("table", {},
        h("thead", {}, h("tr", {}, head.map(text => h("th", { scope: "col" }, inline(text))))),
        h("tbody", {}, body.map(row => h("tr", {}, row.map(text => h("td", {}, inline(text)))))))));
    } else if (/^#{1,6} /.test(line)) {
      out.push(h("h5", {}, inline(line.replace(/^#+ /, ""))));
      i++;
    } else if (ITEM.test(line)) out.push(list(ITEM.exec(line)[1].length));
    else if (line.startsWith(">")) {
      const quote = [];
      for (; i < lines.length && lines[i].startsWith(">"); i++) quote.push(lines[i].replace(/^>\s?/, ""));
      out.push(h("blockquote", {}, inline(quote.join("\n"))));
    } else if (!line.trim()) i++;
    else {
      const text = [line];
      for (i++; i < lines.length && lines[i].trim() && !BLOCK.test(lines[i]); i++) text.push(lines[i]);
      out.push(h("p", {}, inline(text.join("\n"))));
    }
  }
  return h("div", { class: "md" }, out);
}
