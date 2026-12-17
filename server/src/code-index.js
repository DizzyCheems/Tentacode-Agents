'use strict';

/**
 * The index of a project: for every source file, the things it defines (functions, classes, routes,
 * CSS rules), the lines each one begins and ends on, what the file imports and which files import it.
 *
 * No model reads anything here. The files are read by this program, so names and line numbers are
 * exact, a whole project takes well under a second, and a file is read again only when its size or
 * time changed. Measured on 2026-12-16 before this existed: a coder model spent more than 40
 * requests paging through one 69 KB stylesheet, and a slow model took 5m50s to describe 54 files.
 * With the index a coder asks "where is X" and gets the lines, and the lead's map has its structure
 * before any model is asked.
 *
 * It is a guide to where things are, not a parser: a symbol's end is found from the indentation
 * (CSS: from the braces), which is right for formatted code. Every answer carries line numbers of
 * the real file, and what a coder edits is always the real text.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = process.env.TENTACODE_DATA_DIR || path.join(os.homedir(), '.tentacode');
const SKIP_DIRS = new Set(['node_modules', 'vendor', '.git', 'dist', 'build', 'out', 'release', '.next', '.nuxt', '.cache', 'coverage', '__pycache__', '.venv', 'venv', 'env', 'target', 'bin', 'obj', 'uploads', 'storage', 'tmp', 'temp', 'Pods']);
const SOURCE = /\.(c|m)?jsx?$|\.tsx?$|\.py$|\.php$|\.rb$|\.go$|\.rs$|\.java$|\.kt$|\.cs$|\.c$|\.h$|\.cpp$|\.hpp$|\.vue$|\.svelte$|\.sql$|\.prisma$|\.sh$|\.ps1$|\.dart$|\.swift$|\.lua$|\.s?css$|\.less$|\.html?$/i;
const ALSO = /^(package\.json|composer\.json|pyproject\.toml|Cargo\.toml|go\.mod|Dockerfile|docker-compose\.ya?ml|README\.md)$/i;
const MAX_FILES = 1500;
const MAX_BYTES = 400 * 1024;
const VERSION = 4;

const sha = (text) => crypto.createHash('sha1').update(text).digest('hex');
const relOf = (root, abs) => path.relative(root, abs).split(path.sep).join('/');
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();

/** Every source file of the project, in path order. */
function listSource(root) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 12 || out.length >= MAX_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_FILES) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(abs, depth + 1);
      } else if (e.isFile() && (SOURCE.test(e.name) || (depth === 0 && ALSO.test(e.name))) && !/\.min\.(js|css)$/i.test(e.name) && !/\.d\.ts$/i.test(e.name)) {
        try {
          const st = fs.statSync(abs);
          if (st.size > 0 && st.size <= MAX_BYTES) out.push({ path: relOf(root, abs), abs, size: st.size, sig: `${Math.round(st.mtimeMs)}:${st.size}` });
        } catch {
          /* gone */
        }
      }
    }
  };
  walk(root, 0);
  return out;
}

function langOf(rel) {
  const ext = (/\.([a-z0-9]+)$/i.exec(rel)?.[1] || '').toLowerCase();
  if (['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'vue', 'svelte', 'html', 'htm'].includes(ext)) return 'js';
  if (['css', 'scss', 'less'].includes(ext)) return 'css';
  if (ext === 'py') return 'py';
  if (ext === 'php') return 'php';
  if (ext === 'rs') return 'rs';
  if (ext === 'go') return 'go';
  if (ext === 'rb') return 'rb';
  if (ext === 'lua') return 'lua';
  if (ext === 'sql' || ext === 'prisma') return 'sql';
  if (ext === 'sh' || ext === 'ps1') return 'sh';
  if (['java', 'kt', 'cs', 'c', 'h', 'cpp', 'hpp', 'dart', 'swift'].includes(ext)) return 'c';
  return 'text';
}

// ------------------------------------------------------------------ reading one file

const indentOf = (line) => {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += 4;
    else break;
  }
  return n;
};

/** The last line (from 1) of the block that begins on line index i, by indentation. */
function blockEnd(lines, i, lang) {
  const base = indentOf(lines[i]);
  const closer = lang === 'py' ? null : lang === 'rb' || lang === 'lua' || lang === 'sh' ? /^(end|fi|done|esac|[}\])])/ : /^[}\])]/;
  let last = i;
  for (let j = i + 1; j < lines.length; j++) {
    const t = lines[j].trim();
    if (!t) continue;
    const ind = indentOf(lines[j]);
    if (ind > base) {
      last = j;
      continue;
    }
    if (closer && ind === base && closer.test(t)) {
      last = j;
      // ") {" ends the parameters, "} else {" goes on: the block is not over.
      if (/(\{|\(|\[|=>|,)\s*$/.test(t) || /^[}\])]+\s*(else|catch|finally|elseif|elif)\b/.test(t)) continue;
    }
    break;
  }
  return last + 1;
}

const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'else', 'do', 'try', 'with', 'new', 'typeof', 'await', 'super', 'throw', 'case', 'foreach', 'elseif', 'using', 'lock', 'sizeof', 'defined', 'when', 'match', 'delete', 'yield', 'in', 'of', 'and', 'or', 'not']);
const SECTION = /^\s*(?:\/\/+|#+|--)\s*[-=─━*~]{3,}\s*(\S.*?)\s*[-=─━*~]*\s*$/;

// [pattern, kind, which group is the name]. The first that matches a line wins.
const RULES = {
  js: [
    [/^\s*(?:router|app|server|api|routes?)\.(get|post|put|patch|delete|all|use)\(\s*['"`]([^'"`]+)['"`]/, 'route'],
    [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[(<]/, 'function'],
    [/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, 'class'],
    [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|\($|(?:React\.)?(?:memo|forwardRef)\()/, 'function'],
    [/^(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/, 'type'],
    [/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/, 'const'],
    [/^\s{1,6}(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?\*?\s*(#?[A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/, 'method'],
  ],
  py: [
    [/^\s*@\w[\w.]*\.(get|post|put|delete|patch|route)\(\s*['"]([^'"]+)/, 'route'],
    [/^\s*(?:async\s+)?def\s+(\w+)\s*\(/, 'function'],
    [/^\s*class\s+(\w+)/, 'class'],
    [/^([A-Z_][A-Z0-9_]{2,})\s*(?::[^=]+)?=/, 'const'],
  ],
  php: [
    [/^\s*Route::(get|post|put|patch|delete|any|resource|apiResource|view|match)\(\s*['"]([^'"]+)/, 'route'],
    [/^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?(\w+)\s*\(/, 'function'],
    [/^\s*(?:abstract\s+|final\s+|readonly\s+)*(?:class|interface|trait|enum)\s+(\w+)/, 'class'],
  ],
  rs: [
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+(\w+)/, 'function'],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod|type|union)\s+(\w+)/, 'type'],
    [/^\s*impl(?:<[^>]*>)?\s+(.+?)\s*(?:where\b.*)?\{?\s*$/, 'impl'],
    [/^(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?(\w+)\s*:/, 'const'],
  ],
  go: [
    [/^func\s+(?:\([^)]*\)\s*)?(\w+)\s*[(\[]/, 'function'],
    [/^type\s+(\w+)\s+/, 'type'],
  ],
  rb: [
    [/^\s*def\s+((?:self\.)?[\w?!]+)/, 'function'],
    [/^\s*(?:class|module)\s+([\w:]+)/, 'class'],
  ],
  lua: [[/^\s*(?:local\s+)?function\s+([\w.:]+)\s*\(/, 'function']],
  sql: [
    [/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|FUNCTION|PROCEDURE|INDEX|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[]?([\w.]+)/i, 'table'],
    [/^\s*(?:model|enum)\s+(\w+)\s*\{/, 'table'],
  ],
  sh: [[/^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*(?:\(\))?\s*\{\s*$/, 'function']],
  c: [
    [/^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|data|export|partial|base)\s+)*(?:class|interface|enum|struct|trait|object|mixin|extension|record|namespace)\s+(\w+)/, 'class'],
    [/^\s*(?:(?:public|private|protected|internal|override|open|suspend|inline|static|final|mutating|@\w+)\s+)*(?:fun|func)\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?(\w+)\s*[(<]/, 'function'],
    [/^\s*(?:[\w<>[\],?.*&:]+\s+)+\*?(\w+)\s*\([^;{]*\)\s*(?:async\*?\s*|const\s*|override\s*|throws\s+[\w., ]+\s*)?\{\s*$/, 'function'],
  ],
};

/** The opening comment of a file, as its author's own words on what the file is for. */
function headOf(lines, lang) {
  let i = 0;
  while (i < lines.length && i < 8 && (/^\s*$/.test(lines[i]) || /^#!/.test(lines[i]) || /^\s*['"]use (strict|client|server)['"];?\s*$/.test(lines[i]) || /^<\?php\s*$/.test(lines[i]) || /^\s*(declare\s*\(strict_types|namespace\s|package\s|@charset)/.test(lines[i]))) i++;
  const first = (lines[i] || '').trim();
  const out = [];
  if (/^\/\*/.test(first)) {
    for (; i < lines.length && out.length < 14; i++) {
      const s = lines[i].replace(/^\s*\/\*+!?/, '').replace(/\*+\/\s*$/, '').replace(/^\s*\*+ ?/, '').trim();
      if (s && !/^[-=*~─]+$/.test(s)) out.push(s);
      else if (out.length) break;
      if (/\*\//.test(lines[i])) break;
    }
  } else if (/^<!--/.test(first)) {
    for (; i < lines.length && out.length < 8; i++) {
      const s = lines[i].replace(/^\s*<!--+/, '').replace(/--+>\s*$/, '').trim();
      if (s) out.push(s);
      else if (out.length) break;
      if (/-->/.test(lines[i])) break;
    }
  } else if (lang === 'py' && /^[ru]?("""|''')/i.test(first)) {
    const q = /"""/.test(first) ? '"""' : "'''";
    for (let n = 0; i < lines.length && n < 14; i++, n++) {
      const s = lines[i].replace(/^\s*[ru]?("""|''')/i, '').replace(/("""|''')\s*$/, '').trim();
      if (s) out.push(s);
      else if (out.length) break;
      if (n ? lines[i].includes(q) : lines[i].trim().slice(3).includes(q)) break;
    }
  } else {
    const mark = lang === 'css' ? null : ['py', 'rb', 'sh'].includes(lang) ? /^#+!?\s?/ : lang === 'sql' || lang === 'lua' ? /^--+\s?/ : /^\/\/+!?\s?/;
    for (; mark && i < lines.length && out.length < 10; i++) {
      const s = lines[i].trim();
      if (!mark.test(s)) break;
      const body = s.replace(mark, '').trim();
      if (body && !/^[-=*~─]+$/.test(body)) out.push(body);
      else if (out.length) break;
    }
  }
  const text = out.join(' ').replace(/[-=*~─━#]{3,}/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length < 12 || /copyright|licen[sc]e|spdx|eslint|@ts-|prettier|auto-?generated|do not edit|@(flow|jsx|type)\b/i.test(text.slice(0, 90))) return '';
  if (text.length <= 240) return text;
  const cut = text.slice(0, 240);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf(': '));
  return stop > 60 ? cut.slice(0, stop + 1) : `${cut.slice(0, cut.lastIndexOf(' '))} ...`;
}

/** CSS: every rule and at-rule with the lines it spans, section comments, and custom properties. */
function parseCss(text, lineComments) {
  const symbols = [];
  const open = [];
  const n = text.length;
  let line = 1;
  let start = 0;
  let preludeLine = 0;
  for (let i = 0; i < n; ) {
    const ch = text[i];
    if (ch === '\n') {
      line++;
      i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      const body = text.slice(i + 2, end < 0 ? n : end);
      const fresh = !text.slice(start, i).trim();
      if (fresh && !open.length) {
        const name = body.split('\n').map((s) => s.replace(/^[\s*]+/, '').replace(/[-=*~─━#\s]+$/, '').replace(/^[-=*~─━#\s]+/, '')).find(Boolean);
        if (name && name.length <= 80) symbols.push({ name, kind: 'section', line, end: line });
      }
      for (let k = i; k < stop; k++) if (text[k] === '\n') line++;
      i = stop;
      if (fresh) start = i;
    } else if (lineComments && ch === '/' && text[i + 1] === '/' && (i === 0 || /\s/.test(text[i - 1]))) {
      const fresh = !text.slice(start, i).trim();
      while (i < n && text[i] !== '\n') i++;
      if (fresh) start = i;
    } else if (ch === '"' || ch === "'") {
      if (!preludeLine) preludeLine = line;
      i++;
      while (i < n && text[i] !== ch && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      i++;
    } else if (ch === '{') {
      const name = text.slice(start, i).trim().replace(/\s+/g, ' ');
      const sym = { name: name.slice(0, 160) || '(block)', kind: name.startsWith('@') ? 'at' : 'rule', line: preludeLine || line, end: line };
      if (open.length) sym.depth = open.length;
      if (open.length <= 2) symbols.push(sym);
      open.push(sym);
      start = i + 1;
      preludeLine = 0;
      i++;
    } else if (ch === '}') {
      const sym = open.pop();
      if (sym) sym.end = line;
      start = i + 1;
      preludeLine = 0;
      i++;
    } else if (ch === ';') {
      const m = /^(--[\w-]+)\s*:/.exec(text.slice(start, i).trim());
      if (m && open.length) symbols.push({ name: m[1], kind: 'var', line: preludeLine || line, end: line, in: open[open.length - 1].name.slice(0, 60) });
      start = i + 1;
      preludeLine = 0;
      i++;
    } else {
      if (!preludeLine && !/\s/.test(ch)) preludeLine = line;
      i++;
    }
  }
  for (const sym of open) sym.end = line;
  return symbols.sort((a, b) => a.line - b.line || b.end - a.end);
}

function importsOf(text, lang) {
  const out = new Set();
  const grab = (re, g = 1) => {
    for (const m of text.matchAll(re)) if (m[g]) out.add(m[g]);
  };
  if (lang === 'js') {
    grab(/\bimport\s+(?:[^'"`;]*?\sfrom\s+)?['"]([^'"\n]+)['"]/g);
    grab(/\b(?:require|import)\(\s*['"]([^'"\n]+)['"]\s*\)/g);
    grab(/\bexport\s+[^'"`;]*?\sfrom\s+['"]([^'"\n]+)['"]/g);
    grab(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+\.(?:m?js|css))["']/gi);
  } else if (lang === 'css') {
    grab(/@(?:import|use|forward)\s+(?:url\()?['"]([^'"\n]+)['"]/g);
  } else if (lang === 'py') {
    grab(/^\s*from\s+([.\w]+)\s+import\b/gm);
    grab(/^\s*import\s+([\w.]+)/gm);
  } else if (lang === 'php') {
    grab(/^\s*use\s+([\w\\]+)/gm);
    grab(/\b(?:require|include)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*)?['"]([^'"\n]+)['"]/g);
  } else if (lang === 'rs') {
    grab(/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm);
    grab(/\buse\s+(crate::[\w:]+)/g);
  } else if (lang === 'c') {
    grab(/^\s*import\s+['"]([^'"\n]+)['"]/gm);
    grab(/^\s*#include\s+"([^"\n]+)"/gm);
  }
  return [...out].slice(0, 80);
}

/** What one file defines. `text` is the file as it is. */
function parseFile(rel, text) {
  const lang = langOf(rel);
  const lines = text.split(/\r?\n/);
  const out = { lines: lines.length, lang, head: headOf(lines, lang), symbols: [], imports: importsOf(text, lang) };
  if (lang === 'css') {
    out.symbols = parseCss(text, /\.(scss|less)$/i.test(rel));
    return out;
  }
  const rules = RULES[lang];
  if (!rules) return out;
  let inComment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 600) continue;
    const t = line.trim();
    if (inComment) {
      if (t.includes('*/')) inComment = false;
      continue;
    }
    if (t.startsWith('/*') && !t.includes('*/')) {
      inComment = true;
      continue;
    }
    if (!t || t.startsWith('*')) continue;
    const sec = SECTION.exec(line);
    if (sec && sec[1].length <= 80 && /[A-Za-z]/.test(sec[1])) {
      out.symbols.push({ name: sec[1], kind: 'section', line: i + 1, end: i + 1 });
      continue;
    }
    if (/^(\/\/|#(?!\[|include|define|if|pragma)|--\s)/.test(t) && !(lang === 'py' && t.startsWith('@'))) continue;
    for (const [re, kind] of rules) {
      const m = re.exec(line);
      if (!m) continue;
      const name = kind === 'route' ? `${m[1].toUpperCase()} ${m[2]}` : m[1];
      if (NOT_A_NAME.has(name)) continue;
      if (kind === 'const' && /=\s*require\(/.test(t)) break; // an import, not a definition
      const sym = { name, kind: kind === 'function' && indentOf(line) > 0 && (lang === 'py' || lang === 'php' || lang === 'rb') ? 'method' : kind, line: i + 1, end: kind === 'route' && /\)\s*;?\s*$/.test(t) ? i + 1 : blockEnd(lines, i, lang), sig: t.replace(/\s*[{:]\s*$/, '').slice(0, 170) };
      if (lang === 'js' && /^\s*export\b/.test(line)) sym.exported = true;
      if (lang === 'rs' && /^\s*pub\b/.test(line)) sym.exported = true;
      out.symbols.push(sym);
      break;
    }
  }
  // What the file hands to others.
  if (lang === 'js') {
    const named = new Set();
    const all = /\bmodule\.exports\s*=\s*\{([^}]*)\}/.exec(text);
    if (all) for (const part of all[1].split(',')) named.add(part.split(':')[0].replace(/\.\.\./, '').trim());
    for (const m of text.matchAll(/\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) named.add(m[1]);
    for (const m of text.matchAll(/\bexport\s*\{([^}]*)\}/g)) for (const part of m[1].split(',')) named.add(part.split(/\sas\s/)[0].trim());
    for (const m of text.matchAll(/\b(?:module\.exports\s*=|export\s+default)\s+([A-Za-z_$][\w$]*)\s*;?\s*$/gm)) named.add(m[1]);
    named.delete('');
    for (const s of out.symbols) if (named.has(s.name) && indentOf(lines[s.line - 1]) === 0) s.exported = true;
  } else if (lang !== 'rs') {
    for (const s of out.symbols) {
      if (s.kind === 'section' || indentOf(lines[s.line - 1]) > 0) continue;
      if (lang === 'py' && s.name.startsWith('_')) continue;
      if (lang === 'go' && !/^[A-Z]/.test(s.name)) continue;
      s.exported = true;
    }
  }
  return out;
}

// ------------------------------------------------------------------ the whole project

const mem = new Map(); // root -> { at, index }
const cacheFile = (root) => path.join(DATA_DIR, 'maps', `${sha(path.resolve(root).toLowerCase())}.index.json`);

function resolveImport(from, spec, lang, has) {
  const dir = path.posix.dirname(from);
  const tryAll = (base, exts) => {
    const b = path.posix.normalize(base).replace(/^\.\//, '');
    if (b.startsWith('..')) return null;
    for (const e of exts) if (has(b + e)) return b + e;
    return null;
  };
  if (lang === 'js' || lang === 'css') {
    if (!/^[./]/.test(spec) && lang === 'js') return null;
    const base = spec.startsWith('/') ? spec.slice(1) : path.posix.join(dir, spec.replace(/[?#].*$/, ''));
    return tryAll(base, ['', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte', '.css', '.scss', '/index.js', '/index.jsx', '/index.ts', '/index.tsx']) || (lang === 'css' ? tryAll(path.posix.join(dir, path.posix.dirname(spec), `_${path.posix.basename(spec)}`), ['.scss', '']) : null);
  }
  if (lang === 'py') {
    const dots = /^\.+/.exec(spec)?.[0].length || 0;
    const rest = spec.slice(dots).replace(/\./g, '/');
    if (dots) {
      let base = dir;
      for (let i = 1; i < dots; i++) base = path.posix.dirname(base);
      return tryAll(path.posix.join(base, rest), ['.py', '/__init__.py']);
    }
    return tryAll(rest, ['.py', '/__init__.py']) || tryAll(path.posix.join(dir, rest), ['.py', '/__init__.py']);
  }
  if (lang === 'php') {
    if (spec.includes('\\')) {
      const parts = spec.split('\\').filter(Boolean);
      return tryAll(parts.join('/'), ['.php']) || tryAll([parts[0].toLowerCase(), ...parts.slice(1)].join('/'), ['.php']) || tryAll(['src', ...parts.slice(1)].join('/'), ['.php']);
    }
    return tryAll(path.posix.join(dir, spec), ['']) || tryAll(spec.replace(/^\//, ''), ['']);
  }
  if (lang === 'rs') {
    if (spec.startsWith('crate::')) {
      const parts = spec.split('::').slice(1);
      for (let n = parts.length; n > 0; n--) {
        const hit = tryAll(path.posix.join('src', ...parts.slice(0, n)), ['.rs', '/mod.rs']);
        if (hit) return hit;
      }
      return null;
    }
    return tryAll(path.posix.join(dir, spec), ['.rs', '/mod.rs']);
  }
  if (lang === 'c') {
    if (spec.startsWith('package:')) return tryAll(path.posix.join('lib', spec.replace(/^package:[^/]+\//, '')), ['']);
    return tryAll(path.posix.join(dir, spec), ['']);
  }
  return null;
}

/**
 * The index of a project, brought up to date: only files whose size or time changed are read.
 * @returns {{ root, files: Map<string, object>, usedBy: Map<string, string[]>, ms: number, read: number }}
 */
function projectIndex(root, { maxAgeMs = 1500 } = {}) {
  const key = path.resolve(root);
  const known = mem.get(key);
  if (known && Date.now() - known.at < maxAgeMs) return known.index;
  const started = Date.now();
  let before = known ? known.index.files : null;
  if (!before) {
    before = new Map();
    try {
      const disk = JSON.parse(fs.readFileSync(cacheFile(root), 'utf8'));
      if (disk.v === VERSION) for (const [p, e] of Object.entries(disk.files || {})) before.set(p, e);
    } catch {
      /* first time here */
    }
  }
  const files = new Map();
  let read = 0;
  for (const f of listSource(root)) {
    const old = before.get(f.path);
    if (old && old.sig === f.sig) {
      files.set(f.path, old);
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(f.abs, 'utf8');
    } catch {
      continue;
    }
    files.set(f.path, { path: f.path, sig: f.sig, size: f.size, hash: sha(text), ...parseFile(f.path, text) });
    read++;
  }
  const has = (p) => files.has(p);
  const usedBy = new Map();
  for (const [p, e] of files) {
    e.uses = [...new Set((e.imports || []).map((s) => resolveImport(p, s, e.lang, has)).filter((x) => x && x !== p))];
    for (const u of e.uses) usedBy.set(u, [...(usedBy.get(u) || []), p]);
  }
  const index = { root: key, files, usedBy, ms: Date.now() - started, read };
  mem.set(key, { at: Date.now(), index });
  if (read || !known) {
    try {
      fs.mkdirSync(path.dirname(cacheFile(root)), { recursive: true });
      fs.writeFileSync(cacheFile(root), JSON.stringify({ v: VERSION, root: key, at: new Date().toISOString(), files: Object.fromEntries(files) }));
    } catch {
      /* it is then built again next time */
    }
  }
  return index;
}

const texts = new Map(); // abs -> { sig, lines }
/** A file's lines as they are now (kept while the file does not change). */
function linesOf(root, rel) {
  const abs = path.resolve(root, rel);
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    const sig = `${Math.round(st.mtimeMs)}:${st.size}`;
    const hit = texts.get(abs);
    if (hit && hit.sig === sig) return hit.lines;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    if (texts.size > 3000) texts.clear();
    texts.set(abs, { sig, lines });
    return lines;
  } catch {
    return null;
  }
}

/** One file's entry, as the file is this moment (also a file the project listing leaves out). */
function entryOf(root, rel) {
  const r = norm(rel);
  const abs = path.resolve(root, r);
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
  const sig = `${Math.round(st.mtimeMs)}:${st.size}`;
  const index = projectIndex(root, { maxAgeMs: 60000 });
  const known = index.files.get(r);
  if (known && known.sig === sig) return known;
  const lines = linesOf(root, r);
  if (!lines) return null;
  const text = lines.join('\n');
  const entry = { path: r, sig, size: st.size, hash: sha(text), ...parseFile(r, text), uses: known?.uses || [] };
  if (known) index.files.set(r, entry);
  return entry;
}

// ------------------------------------------------------------------ what agents ask

const KIND = { function: 'fn', method: 'method', class: 'class', type: 'type', const: 'const', route: 'route', rule: '', at: '', section: '§', table: 'table', impl: 'impl', var: 'var' };
const label = (s) => (s.kind === 'section' ? `§ ${s.name}` : s.kind === 'rule' || s.kind === 'at' ? s.name : s.kind === 'route' ? `route ${s.name}` : s.sig || `${KIND[s.kind] || s.kind} ${s.name}`);

/** A short form for the map: name(parameters). */
function short(s) {
  if (s.kind === 'route') return s.name;
  if (s.kind === 'class' || s.kind === 'type' || s.kind === 'table' || s.kind === 'impl') return `${s.kind} ${s.name}`;
  if (s.kind === 'const') return s.name;
  const m = s.sig ? /\(([^)]*)\)?/.exec(s.sig.slice(s.sig.indexOf(s.name) + s.name.length)) : null;
  return `${s.name}(${m ? m[1].replace(/\s+/g, ' ').slice(0, 70) : ''})`;
}

/** Runs of CSS rules that share a leading name, as one line each: a long stylesheet at a glance. */
function cssGroups(symbols) {
  const out = [];
  const stem = (name) => (/[.#]?[A-Za-z][A-Za-z0-9]*/.exec(name.replace(/^[\s:*>+~[\]]+/, ''))?.[0] || name.slice(0, 12)).toLowerCase();
  for (const s of symbols) {
    if (s.kind === 'var' || s.depth) continue;
    if (s.kind === 'section' || s.kind === 'at') {
      out.push({ line: s.line, end: s.end, text: label(s) });
      continue;
    }
    const k = stem(s.name);
    const last = out[out.length - 1];
    if (last && last.stem === k) {
      last.end = s.end;
      last.count++;
      if (last.names.length < 4 && !last.names.includes(s.name)) last.names.push(s.name);
    } else out.push({ line: s.line, end: s.end, stem: k, count: 1, names: [s.name] });
  }
  return out.map((g) => ({ line: g.line, end: g.end, text: g.text || (g.count === 1 ? g.names[0] : `${g.stem}*  (${g.count} rules: ${g.names.map((x) => x.slice(0, 40)).join(' | ')}${g.count > g.names.length ? ' ...' : ''})`) }));
}

/**
 * The outline of a file: what it defines and on which lines. `filter` keeps the names that contain it.
 */
function outline(root, rel, { filter = '', cap = 12000 } = {}) {
  const e = entryOf(root, rel);
  if (!e) return `${norm(rel)} does not exist (or is not a text file).`;
  const want = String(filter || '').toLowerCase().trim();
  let syms = e.symbols.filter((s) => s.kind !== 'var' || want);
  if (want) syms = syms.filter((s) => `${s.name} ${s.sig || ''}`.toLowerCase().includes(want));
  const head = `OUTLINE of ${e.path}: ${e.lines} lines, ${e.symbols.filter((s) => s.kind !== 'var' && s.kind !== 'section').length} definitions${want ? `; showing those that contain "${filter}" (${syms.length})` : ''}. Lines are first-last.`;
  if (!syms.length) return `${head}\n${want ? 'None. Try search for text that is not a name.' : 'Nothing found to list: read it with read_file.'}`;
  let rows;
  if (e.lang === 'css' && !want && syms.length > 90) rows = cssGroups(syms).map((g) => `${String(g.line).padStart(5)}-${String(g.end).padEnd(5)} ${g.text}`);
  else {
    const stack = [];
    rows = syms.map((s) => {
      while (stack.length && stack[stack.length - 1] < s.line) stack.pop();
      const row = `${String(s.line).padStart(5)}-${String(s.end).padEnd(5)} ${'  '.repeat(Math.min(stack.length, 4))}${label(s).slice(0, 150)}${s.exported ? '  [exported]' : ''}`;
      if (s.end > s.line && s.kind !== 'section') stack.push(s.end);
      return row;
    });
  }
  const out = [head];
  let used = head.length;
  for (let i = 0; i < rows.length; i++) {
    if (used + rows[i].length > cap) {
      out.push(`[${rows.length - i} more line(s) not shown: call outline with a filter (a word of the name)]`);
      break;
    }
    out.push(rows[i]);
    used += rows[i].length + 1;
  }
  return out.join('\n');
}

/** The innermost definition a line of a file lies in, or null. */
function symbolAt(entry, line) {
  let best = null;
  for (const s of entry?.symbols || []) {
    if (s.kind === 'section' || s.kind === 'var' || s.line > line || s.end < line) continue;
    if (!best || s.end - s.line <= best.end - best.line) best = s;
  }
  return best;
}

const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A pattern that finds a name as a whole word (CSS names may hold dashes). */
function wordRe(name) {
  const bare = name.replace(/^[.#]/, '');
  return /-/.test(bare) || /^[.#]/.test(name) || bare.startsWith('--') ? new RegExp(`(?<![\\w-])${esc(bare)}(?![\\w-])`) : new RegExp(`(?<![\\w$])${esc(bare)}(?![\\w$])`);
}

/** Where a name is defined: [{ path, symbol }], the closest matches first. */
function definitions(root, name, { limit = 30, only = null } = {}) {
  const bare = String(name || '').trim().replace(/\(.*$/, '');
  if (!bare) return [];
  const low = bare.toLowerCase();
  const css = /^[.#]|^--/.test(bare) || /-/.test(bare);
  const re = wordRe(bare);
  const exact = [];
  const loose = [];
  // `only`: one file, read as it is this moment (a coder asks about the file it is editing).
  const one = only ? entryOf(root, only) : null;
  for (const [p, e] of only ? (one ? [[one.path, one]] : []) : projectIndex(root, { maxAgeMs: 400 }).files) {
    for (const s of e.symbols) {
      if (s.kind === 'section') continue;
      if (s.kind === 'rule' || s.kind === 'at') {
        if (re.test(s.name) && (css || new RegExp(`[.#]${esc(bare)}(?![\\w-])`).test(s.name))) exact.push({ path: p, symbol: s });
      } else if (s.name === bare || s.name === bare.replace(/^.*\./, '')) exact.push({ path: p, symbol: s });
      else if (s.name.toLowerCase() === low) loose.push({ path: p, symbol: s });
    }
  }
  return [...exact, ...loose].slice(0, limit);
}

/** A symbol's lines, numbered, with the comment that stands directly above it. */
function excerpt(root, rel, from, to, { max = 400 } = {}) {
  const lines = linesOf(root, rel);
  if (!lines) return null;
  let a = Math.max(1, from);
  while (a > 1 && a > from - 12 && /^\s*(\/\/|\/\*|\*|#(?!\s*(include|define))|@\w)/.test(lines[a - 2] || '')) a--;
  const b = Math.min(lines.length, to, a + max - 1);
  return { from: a, to: b, total: lines.length, cut: b < Math.min(lines.length, to), text: lines.slice(a - 1, b).map((l, i) => `${a + i}\t${l}`).join('\n') };
}

/**
 * Everything about a name in one answer: where it is defined (with the code when it is short) and
 * every place that uses it.
 */
function find(root, name, { cap = 14000 } = {}) {
  const bare = String(name || '').trim().replace(/\(.*$/, '');
  if (bare.length < 2) return 'Give a name: a function, class, component, CSS class (.name), id (#name) or custom property (--name).';
  const index = projectIndex(root, { maxAgeMs: 400 });
  const defs = definitions(root, bare);
  const out = [];
  const defLines = new Set();
  if (defs.length) {
    out.push(`DEFINED (${defs.length}):`);
    for (const d of defs.slice(0, 20)) {
      out.push(`  ${d.path}:${d.symbol.line}-${d.symbol.end}  ${label(d.symbol).slice(0, 150)}${d.symbol.in ? `  (in ${d.symbol.in})` : ''}`);
      defLines.add(`${d.path}:${d.symbol.line}`);
    }
    if (defs.length > 20) out.push(`  [${defs.length - 20} more]`);
    let room = 6000;
    for (const d of defs.slice(0, defs.length <= 3 ? 3 : 1)) {
      if (d.symbol.kind === 'var' || d.symbol.end - d.symbol.line > 70) continue;
      const ex = excerpt(root, d.path, d.symbol.line, d.symbol.end);
      if (!ex || ex.text.length > room) continue;
      room -= ex.text.length;
      out.push('', `${d.path}, lines ${ex.from}-${ex.to}:`, ex.text);
    }
  } else out.push(`No definition named "${bare}" in the index (it may be defined in a way the index does not see: the uses below, or search, will show).`);
  const re = wordRe(bare);
  const hits = [];
  let files = 0;
  let total = 0;
  for (const [p, e] of index.files) {
    const lines = linesOf(root, p);
    if (!lines) continue;
    let inFile = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 2000 || !re.test(lines[i]) || defLines.has(`${p}:${i + 1}`)) continue;
      total++;
      if (inFile++ < 12 && hits.length < 90) {
        const inside = symbolAt(e, i + 1);
        hits.push(`  ${p}:${i + 1}${inside && inside.line !== i + 1 ? ` [in ${inside.name.slice(0, 40)}]` : ''}: ${lines[i].trim().slice(0, 180)}`);
      }
    }
    if (inFile) files++;
  }
  out.push('', total ? `USED in ${total} place(s) of ${files} file(s):` : 'USED nowhere else.', ...hits);
  if (total > hits.length) out.push(`  [${total - hits.length} more not shown: search within one folder or file]`);
  const text = out.join('\n');
  return text.length > cap ? `${text.slice(0, cap)}\n[cut]` : text;
}

/**
 * The code a task most likely needs, found by the names the task itself uses: each name that is
 * also a definition in the project brings that definition's lines. Exact matching only, so what
 * comes back is really the thing named.
 *
 * @param {string[]} near   files to look in for any word of the task (the module's own files);
 *                          elsewhere only names that cannot be ordinary words count
 */
function relevant(root, task, { near = [], skip = [], cap = 14000, each = 60 } = {}) {
  const index = projectIndex(root);
  const text = String(task || '');
  const strong = new Set();
  const weak = new Set();
  for (const m of text.matchAll(/`([^`\n]{2,80})`/g)) strong.add(m[1].trim().replace(/\(.*$/, '').replace(/^.*[/\\]/, ''));
  for (const m of text.matchAll(/(?<![\w/-])([.#][A-Za-z_][\w-]{2,})/g)) strong.add(m[1]);
  for (const m of text.matchAll(/(?<![\w-])--[a-z][\w-]{2,}/g)) strong.add(m[0]);
  for (const m of text.matchAll(/(?<![\w$.-])([A-Za-z_$][\w$]{3,})(?![\w$-])/g)) (/[a-z0-9][A-Z]|_[a-z0-9]/.test(m[1]) ? strong : weak).add(m[1]);
  const nearSet = new Set(near.map(norm));
  const skipSet = new Set(skip.map(norm));
  const picked = [];
  const seen = new Set();
  const take = (name, onlyNear) => {
    for (const d of definitions(root, name, { limit: 8 })) {
      if (d.symbol.kind === 'var' || skipSet.has(d.path) || (onlyNear && !nearSet.has(d.path))) continue;
      const k = `${d.path}:${d.symbol.line}`;
      if (seen.has(k)) continue;
      seen.add(k);
      picked.push({ ...d, name, rank: (nearSet.has(d.path) ? 0 : 2) + (onlyNear ? 1 : 0) });
    }
  };
  for (const n of strong) if (n.length >= 3) take(n, false);
  for (const n of weak) if (!strong.has(n)) take(n, true);
  picked.sort((a, b) => a.rank - b.rank);
  const out = [];
  let used = 0;
  let left = 0;
  for (const d of picked) {
    const ex = excerpt(root, d.path, d.symbol.line, d.symbol.end, { max: each });
    if (!ex) continue;
    const block = `${d.path}, lines ${ex.from}-${ex.to}${ex.cut ? ` (goes on to line ${d.symbol.end})` : ''}  [${d.name}]:\n${ex.text}`;
    if (used + block.length > cap || out.length >= 14) {
      left++;
      continue;
    }
    out.push(block);
    used += block.length;
  }
  return { blocks: out, left, files: index.files.size };
}

module.exports = { projectIndex, entryOf, linesOf, listSource, parseFile, outline, find, definitions, excerpt, relevant, symbolAt, short, label, langOf, MAX_FILES };
