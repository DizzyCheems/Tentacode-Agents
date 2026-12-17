import React from 'react';

/**
 * What an agent wrote, set as a document.
 *
 * Agents write Markdown. Shown as raw text it is one grey block: the line breaks collapse and the
 * marks (`**`, `1.`, `|`) sit in the words. Here it becomes what it describes: headings, numbered
 * and bulleted lists (nested, with their sub-lines), tables, quotes, rules, code blocks, and inside
 * a line bold, italic, struck text, inline code and links.
 *
 * Everything is built as React nodes, never as HTML, so nothing an agent writes can run in the page.
 * Whatever is not recognised stays as the text it is.
 *
 * `streaming`: the reply is still being written. The same structure is drawn as it grows, and each
 * new word fades in (keys are positional, so words already on screen are left alone).
 */

const INLINE =
  /(`[^`\n]+`)|\[([^\]\n]+)\]\(([^)\s]+)\)|(\*\*|__)(?=\S)([\s\S]+?)(?<=\S)\4|~~(?=\S)([\s\S]+?)(?<=\S)~~|(?<![\w*])\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?![\w*])|(?<![\w_])_(?=[^\s_])([^_\n]+?)(?<=[^\s_])_(?![\w_])|(https?:\/\/[^\s<>()[\]]+[^\s<>()[\].,;:!?'"])/g;

/** Plain words: as they are, or each in a span that fades in while the reply is being written. */
function words(text, key, stream) {
  if (!stream) return text;
  return text.split(/(\s+)/).map((w, i) =>
    /^\s*$/.test(w) ? (
      w
    ) : (
      <span key={`${key}w${i}`} className="streamword">
        {w}
      </span>
    ),
  );
}

const safeHref = (url) => (/^(https?:|mailto:)/i.test(url) ? url : null);

/** Bold, italic, struck, code and links inside one run of text. */
function inline(text, key, stream) {
  const out = [];
  let last = 0;
  let n = 0;
  INLINE.lastIndex = 0;
  const matches = [...text.matchAll(INLINE)];
  for (const m of matches) {
    const k = `${key}i${n++}`;
    if (m.index > last) out.push(<React.Fragment key={`${k}t`}>{words(text.slice(last, m.index), `${k}t`, stream)}</React.Fragment>);
    if (m[1]) out.push(<code key={k}>{m[1].slice(1, -1)}</code>);
    else if (m[2]) {
      const href = safeHref(m[3]);
      out.push(
        href ? (
          <a key={k} href={href} target="_blank" rel="noreferrer noopener">
            {inline(m[2], k, stream)}
          </a>
        ) : (
          <span key={k} className="prose-ref" title={m[3]}>
            {inline(m[2], k, stream)}
          </span>
        ),
      );
    } else if (m[5]) out.push(<strong key={k}>{inline(m[5], k, stream)}</strong>);
    else if (m[6]) out.push(<del key={k}>{inline(m[6], k, stream)}</del>);
    else if (m[7] || m[8]) out.push(<em key={k}>{inline(m[7] || m[8], k, stream)}</em>);
    else if (m[9]) {
      out.push(
        <a key={k} href={m[9]} target="_blank" rel="noreferrer noopener">
          {m[9]}
        </a>,
      );
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(<React.Fragment key={`${key}tail`}>{words(text.slice(last), `${key}tail`, stream)}</React.Fragment>);
  return out;
}

// ------------------------------------------------------------------- blocks

const FENCE = /^\s{0,3}(```+|~~~+)\s*([\w+#.-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,4}[.)])(\s+)(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const TABLE_ROW = /^\s*\|?.*\|.*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const cells = (row) =>
  row
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));

const startsBlock = (line, next) =>
  FENCE.test(line) || HEADING.test(line) || RULE.test(line) || ITEM.test(line) || QUOTE.test(line) || (TABLE_ROW.test(line) && next != null && TABLE_RULE.test(next));

/** Lines -> blocks. Lists and quotes hold blocks of their own. */
function parse(lines) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    let m;
    if ((m = FENCE.exec(line))) {
      const close = m[1][0];
      const body = [];
      i += 1;
      while (i < lines.length && !(lines[i].trim().startsWith(close.repeat(3)) && /^\s{0,3}(```+|~~~+)\s*$/.test(lines[i]))) body.push(lines[i++]);
      i += 1;
      blocks.push({ t: 'code', lang: m[2] || '', text: body.join('\n') });
    } else if ((m = HEADING.exec(line))) {
      blocks.push({ t: 'heading', level: m[1].length, text: m[2] });
      i += 1;
    } else if (RULE.test(line) && !ITEM.test(line)) {
      blocks.push({ t: 'rule' });
      i += 1;
    } else if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : null));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]));
      blocks.push({ t: 'table', head, align, rows });
    } else if ((m = QUOTE.exec(line))) {
      const inner = [];
      while (i < lines.length && (QUOTE.test(lines[i]) || (lines[i].trim() && inner.length && !startsBlock(lines[i], lines[i + 1])))) {
        const q = QUOTE.exec(lines[i]);
        inner.push(q ? q[1] : lines[i]);
        i += 1;
      }
      blocks.push({ t: 'quote', blocks: parse(inner) });
    } else if ((m = ITEM.exec(line))) {
      const indent = m[1].length;
      const ordered = /\d/.test(m[2]);
      const list = { t: 'list', ordered, start: ordered ? parseInt(m[2], 10) : null, items: [] };
      while (i < lines.length) {
        const it = ITEM.exec(lines[i]);
        // Another item of this list: same depth, same kind.
        if (!it || it[1].length > indent + 1 || it[1].length < indent || /\d/.test(it[2]) !== ordered) break;
        const inside = it[1].length + it[2].length + it[3].length;
        const body = [it[4]];
        i += 1;
        while (i < lines.length) {
          const l = lines[i];
          if (!l.trim()) {
            // A blank line stays in the item only when what follows is still indented under it.
            let j = i + 1;
            while (j < lines.length && !lines[j].trim()) j += 1;
            if (j < lines.length && lines[j].search(/\S/) >= Math.min(inside, indent + 2)) {
              body.push('');
              i += 1;
              continue;
            }
            break;
          }
          const depth = l.search(/\S/);
          if (depth < Math.min(inside, indent + 2)) break;
          body.push(l.slice(Math.min(depth, inside)));
          i += 1;
        }
        const task = /^\[( |x|X)\]\s+/.exec(body[0]);
        if (task) body[0] = body[0].slice(task[0].length);
        list.items.push({ blocks: parse(body), task: task ? task[1] !== ' ' : null });
        // Blank lines between items of the same list.
        let j = i;
        while (j < lines.length && !lines[j].trim()) j += 1;
        const nextItem = j < lines.length ? ITEM.exec(lines[j]) : null;
        if (j > i && nextItem && nextItem[1].length === indent && /\d/.test(nextItem[2]) === ordered) i = j;
      }
      blocks.push(list);
    } else {
      const para = [line];
      i += 1;
      while (i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1])) para.push(lines[i++]);
      blocks.push({ t: 'p', lines: para });
    }
  }
  return blocks;
}

/** A paragraph's lines: a line break where the writer put one. */
function paragraph(lines, key, stream) {
  return lines.map((l, i) => (
    <React.Fragment key={`${key}l${i}`}>
      {i > 0 && <br />}
      {inline(l.trim(), `${key}l${i}`, stream)}
    </React.Fragment>
  ));
}

function render(blocks, key, stream) {
  return blocks.map((b, i) => {
    const k = `${key}b${i}`;
    if (b.t === 'p') return <p key={k}>{paragraph(b.lines, k, stream)}</p>;
    if (b.t === 'heading') {
      const Tag = `h${Math.min(6, Math.max(1, b.level))}`;
      return <Tag key={k}>{inline(b.text, k, stream)}</Tag>;
    }
    if (b.t === 'rule') return <hr key={k} />;
    if (b.t === 'code') {
      return (
        <div key={k} className="prose-code">
          {b.lang && <span className="prose-code__lang">{b.lang}</span>}
          <pre>{b.text}</pre>
        </div>
      );
    }
    if (b.t === 'quote') return <blockquote key={k}>{render(b.blocks, k, stream)}</blockquote>;
    if (b.t === 'table') {
      const style = (c) => (b.align[c] ? { textAlign: b.align[c] } : undefined);
      return (
        <div key={k} className="prose-table">
          <table>
            <thead>
              <tr>
                {b.head.map((c, j) => (
                  <th key={j} style={style(j)}>
                    {inline(c, `${k}h${j}`, stream)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, j) => (
                <tr key={j}>
                  {b.head.map((_, c) => (
                    <td key={c} style={style(c)}>
                      {inline(r[c] || '', `${k}r${j}c${c}`, stream)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    if (b.t === 'list') {
      const List = b.ordered ? 'ol' : 'ul';
      return (
        <List key={k} start={b.ordered && b.start !== 1 ? b.start : undefined}>
          {b.items.map((item, j) => {
            const ik = `${k}li${j}`;
            // One paragraph: the words sit in the item itself. More: the item is a small document.
            const single = item.blocks.length === 1 && item.blocks[0].t === 'p';
            const first = item.blocks[0];
            return (
              <li key={ik} className={item.task != null ? 'prose-task' : undefined}>
                {item.task != null && <span className={`prose-check${item.task ? ' is-done' : ''}`} aria-label={item.task ? 'done' : 'not done'} />}
                {single
                  ? paragraph(first.lines, ik, stream)
                  : first && first.t === 'p'
                    ? [<span key={`${ik}lead`} className="prose-lead">{paragraph(first.lines, `${ik}lead`, stream)}</span>, ...render(item.blocks.slice(1), ik, stream)]
                    : render(item.blocks, ik, stream)}
              </li>
            );
          })}
        </List>
      );
    }
    return null;
  });
}

export default function Prose({ text, streaming = false }) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  return <div className={`code-prose${streaming ? ' code-prose--live' : ''}`}>{render(parse(lines), 'p', streaming)}</div>;
}
