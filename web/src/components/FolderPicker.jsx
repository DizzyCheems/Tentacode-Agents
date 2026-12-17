import React, { useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import Collapse from './Collapse';
import { relativeTime } from '../lib/format';

/**
 * Pick the folder whose chats the sidebar lists.
 *
 * Sessions are grouped by the folder they ran in, shown as a tree so a parent
 * folder (say `C:/xampp/htdocs`) can be picked too -- that shows the chats of
 * every project beneath it. Chains of folders with nothing of their own
 * collapse into one row (`C:/Users/JUSTINE/Documents`), like an explorer's
 * compact folders. Typing filters to a flat list of matching folders instead.
 */

const OPEN_PREF = 'tentacode.foldersOpen';
const keyOf = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function buildTree(folders) {
  const root = { key: '', name: '', path: '', own: 0, total: 0, last: null, children: new Map() };
  for (const f of folders) {
    const parts = f.path.replace(/^([a-z]):/, (m, d) => `${d.toUpperCase()}:`).split('/').filter(Boolean);
    let node = root;
    let path = '';
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      const k = part.toLowerCase();
      if (!node.children.has(k)) {
        node.children.set(k, { key: keyOf(path), name: part, path, own: 0, total: 0, last: null, children: new Map() });
      }
      node = node.children.get(k);
      node.total += f.sessions;
      if (!node.last || String(f.lastActivity) > String(node.last)) node.last = f.lastActivity;
    }
    node.own += f.sessions;
  }
  // Fold "a / b / c" chains where the middle folders hold no chats of their own.
  const compact = (node) => {
    let n = node;
    while (n.own === 0 && n.children.size === 1) {
      const [child] = n.children.values();
      n = { ...child, name: `${n.name}/${child.name}` };
    }
    const kids = [...n.children.values()].map(compact).sort((a, b) => String(b.last).localeCompare(String(a.last)));
    return { ...n, kids };
  };
  return [...root.children.values()].map(compact).sort((a, b) => b.total - a.total);
}

function Row({ node, depth, selected, open, onToggle, onSelect, onNew }) {
  const isOpen = open.has(node.key);
  const isSel = selected === node.key;
  // A selected folder's ancestors are marked, so the selection is findable when collapsed.
  const holdsSel = !isSel && selected && selected.startsWith(node.key + '/');
  return (
    <>
      <div className={`ftree__row${isSel ? ' is-active' : ''}${holdsSel ? ' is-path' : ''}`} style={{ '--depth': depth }}>
        <button
          className={`ftree__caret${node.kids.length ? '' : ' is-leaf'}`}
          onClick={() => onToggle(node.key)}
          aria-label={isOpen ? 'Collapse' : 'Expand'}
          tabIndex={node.kids.length ? 0 : -1}
        >
          <Icon name={isOpen ? 'expandLess' : 'expandMore'} size={12} />
        </button>
        <button className="ftree__name" onClick={() => onSelect(isSel ? null : node.path)} title={`${node.path}\n${node.total} chats · last ${relativeTime(node.last)}`}>
          <Icon name="folder" size={13} />
          <span>{node.name}</span>
          <span className="ftree__n">{node.total}</span>
        </button>
        {onNew && (
          <button className="ftree__new" onClick={() => onNew(node.path)} title={`New conversation in ${node.path}`} aria-label={`New conversation in ${node.name}`}>
            <Icon name="add" size={12} />
          </button>
        )}
      </div>
      {node.kids.length > 0 && (
        <Collapse open={isOpen}>
          {node.kids.map((k) => <Row key={k.key} node={k} depth={depth + 1} selected={selected} open={open} onToggle={onToggle} onSelect={onSelect} onNew={onNew} />)}
        </Collapse>
      )}
    </>
  );
}

export default function FolderPicker({ folders, selected, onSelect, onNew }) {
  const [expanded, setExpanded] = useState(() => localStorage.getItem(OPEN_PREF) !== '0');
  const [query, setQuery] = useState('');
  const tree = useMemo(() => buildTree(folders || []), [folders]);
  const selKey = selected ? keyOf(selected) : null;

  // Which folders are expanded. Seeded once, when the folder list first
  // arrives: two levels deep, plus the way down to whatever is selected. After
  // that it is only what the user opens and closes.
  const [open, setOpen] = useState(() => new Set());
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || tree.length === 0) return;
    seeded.current = true;
    const s = new Set();
    for (const n of tree) {
      s.add(n.key);
      for (const k of n.kids) if (k.kids.length) s.add(k.key);
    }
    if (selKey) {
      const walk = (nodes) => {
        for (const n of nodes) {
          if (selKey.startsWith(n.key + '/')) {
            s.add(n.key);
            walk(n.kids);
          }
        }
      };
      walk(tree);
    }
    setOpen(s);
  }, [tree, selKey]);
  const openSet = open;
  const toggle = (key) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const flat = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    return (folders || []).filter((f) => f.path.toLowerCase().includes(q));
  }, [folders, query]);

  const name = selected ? selected.replace(/\\/g, '/').split('/').filter(Boolean).pop() : null;

  return (
    <section className="sidebar__section ftree">
      <h2 className="sidebar__heading ftree__heading">
        <button
          className="ftree__toggle"
          onClick={() => {
            setExpanded((e) => !e);
            localStorage.setItem(OPEN_PREF, expanded ? '0' : '1');
          }}
          aria-expanded={expanded}
        >
          <Icon name={expanded ? 'expandLess' : 'expandMore'} size={12} />
          Folder
        </button>
        <span className="ftree__current" title={selected || 'Chats from every folder'}>
          {name || 'all folders'}
        </span>
        {selected && (
          <button className="ftree__clear" onClick={() => onSelect(null)} title="Show chats from every folder">
            <Icon name="close" size={12} />
          </button>
        )}
      </h2>
      <Collapse open={expanded}>
        <div className="ftree__panel">
          <input
            className="ftree__search"
            type="search"
            placeholder="Find a folder…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Find a folder"
          />
          <div className="ftree__list">
            {flat
              ? flat.map((f) => (
                  <div key={f.key} className={`ftree__row ftree__row--flat${selKey === f.key ? ' is-active' : ''}`}>
                    <button className="ftree__name" onClick={() => onSelect(selKey === f.key ? null : f.path)} title={f.path}>
                      <Icon name="folder" size={13} />
                      <span className="ftree__flatpath">{f.path}</span>
                      <span className="ftree__n">{f.sessions}</span>
                    </button>
                    {onNew && (
                      <button className="ftree__new" onClick={() => onNew(f.path)} title={`New conversation in ${f.path}`} aria-label="New conversation here">
                        <Icon name="add" size={12} />
                      </button>
                    )}
                  </div>
                ))
              : tree.map((n) => <Row key={n.key} node={n} depth={0} selected={selKey} open={openSet} onToggle={toggle} onSelect={onSelect} onNew={onNew} />)}
            {flat && flat.length === 0 && <p className="sidebar__empty">No folder matches.</p>}
            {!flat && tree.length === 0 && <p className="sidebar__empty">No folders yet.</p>}
          </div>
        </div>
      </Collapse>
    </section>
  );
}
