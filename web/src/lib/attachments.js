import { useCallback, useState } from 'react';
import { api } from './api';

/**
 * Things attached to a message: images, documents, any file, whole folders.
 *
 * An image goes to the model as a picture. Everything else goes as a *place on this computer*: the
 * message ends with a short list of paths and the agent opens them with its own tools, which is how
 * it reads a 300-page PDF or a project folder without any of it being squeezed into the message.
 *
 * Where a path comes from, best first:
 *   1. the clipboard. Something copied in File Explorer and pasted here is still where it was, and
 *      the server (which runs on this computer) can ask Windows for its path;
 *   2. the desktop app, which is told where a dropped or picked file lives;
 *   3. a copy. A browser never tells a page a path, so the file is uploaded to the local server and
 *      the copy's path is used. A folder is copied with its shape, within limits.
 */

/** The CLI caps piped stdin at 10MB for the whole message, so one image stays well under that. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 60 * 1024 * 1024;
const MAX_FOLDER_FILES = 300;
const MAX_FOLDER_BYTES = 80 * 1024 * 1024;
/** Folders that are never worth copying: dependencies, caches, build output, version history. */
const SKIP = new Set(['node_modules', '.git', 'vendor', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.cache', 'target', '.gradle', '.idea']);
const PASTE_INSTEAD = 'Copy it in File Explorer and paste it here instead: then it is read where it is, with no copy.';

/** Read a File into the base64 block the CLI expects in a content array. */
export function readImage(file) {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error(`${file.name || 'that file'} is not an image`));
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      reject(new Error(`${file.name || 'that image'} is too large to attach as a picture (limit 8MB)`));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('could not read that image'));
    reader.onload = () => {
      const match = /^data:([^;]+);base64,(.*)$/s.exec(String(reader.result));
      if (!match) {
        reject(new Error('unsupported image format'));
        return;
      }
      resolve({ mediaType: match[1], data: match[2], dataUrl: String(reader.result), name: file.name || 'pasted image', bytes: file.size });
    };
    reader.readAsDataURL(file);
  });
}

/** Where the desktop app says this file lives; '' in a browser, or for a file that is not on disk. */
function desktopPath(file) {
  try {
    return window.tentacodeDesktop?.pathForFile?.(file) || '';
  } catch {
    return '';
  }
}

const batchId = () => `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function readEntries(dir) {
  return new Promise((resolve, reject) => {
    const reader = dir.createReader();
    const all = [];
    const more = () =>
      reader.readEntries((chunk) => {
        if (!chunk.length) resolve(all);
        else {
          all.push(...chunk);
          more();
        }
      }, reject);
    more();
  });
}

const fileOf = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));

/**
 * What a paste or a drop holds. Must be called while the event is being handled: the browser
 * empties the list as soon as the handler returns.
 *
 * @returns {Array<{file: File|null, entry: FileSystemEntry|null}>}
 */
export function capture(dataTransfer) {
  const picked = [...(dataTransfer?.items || [])]
    .filter((item) => item.kind === 'file')
    .map((item) => ({ file: item.getAsFile(), entry: typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null }));
  if (!picked.length) for (const file of dataTransfer?.files || []) picked.push({ file, entry: null });
  return picked.filter((p) => p.file || p.entry);
}

/** Copy a dropped folder to the local server, keeping its shape. */
async function copyFolder(entry, batch, errors) {
  const found = [];
  let bytes = 0;
  let over = false;
  const walk = async (dir, prefix) => {
    for (const child of await readEntries(dir)) {
      if (over) return;
      if (child.isDirectory) {
        if (!SKIP.has(child.name)) await walk(child, `${prefix}/${child.name}`);
      } else {
        const file = await fileOf(child);
        bytes += file.size;
        found.push({ file, name: `${prefix}/${child.name}` });
        if (found.length > MAX_FOLDER_FILES || bytes > MAX_FOLDER_BYTES) over = true;
      }
    }
  };
  await walk(entry, entry.name);
  if (over) {
    errors.push(`The folder ${entry.name} is too large to copy in (more than ${MAX_FOLDER_FILES} files or 80MB). ${PASTE_INSTEAD}`);
    return null;
  }
  if (!found.length) {
    errors.push(`The folder ${entry.name} has no files to attach.`);
    return null;
  }
  let top = null;
  for (const item of found) top = (await api.uploadAttachment(batch, item.name, item.file)).top;
  return { path: top, name: entry.name, kind: 'folder', copy: true, count: found.length };
}

/**
 * Turn what was pasted, dropped or picked into pictures and places.
 *
 * @param picked         from capture(), or [{file, entry: null}] for the file picker
 * @param fromClipboard  it was pasted: ask the computer what is on the clipboard first
 * @param wantImages     false where only text can be sent (a crew's task): an image is then a file
 * @returns {{images: object[], refs: Array<{path, name, kind, copy?, count?}>, errors: string[]}}
 */
export async function resolveAttachments(picked, { fromClipboard = false, wantImages = true } = {}) {
  const images = [];
  const refs = [];
  const errors = [];
  const asImage = (file) => wantImages && file && file.type.startsWith('image/') && file.size <= MAX_IMAGE_BYTES;
  const addImage = async (file) => {
    try {
      images.push(await readImage(file));
    } catch (err) {
      errors.push(err.message);
    }
  };

  // In the desktop app every pasted file already says where it lives: no need to ask the computer.
  const allLocated = picked.length > 0 && picked.every((p) => p.file && desktopPath(p.file));
  // Pictures that go to the model as pictures (a pasted screenshot) need no path either.
  const allPictures = picked.length > 0 && picked.every((p) => asImage(p.file));
  if (fromClipboard && !allLocated && !allPictures) {
    let known = [];
    try {
      known = (await api.clipboardFiles()).files || [];
    } catch {
      /* no clipboard access (another system, an older server): fall through to the files themselves */
    }
    if (known.length) {
      for (const k of known) {
        const file = picked.find((p) => p.file && p.file.name === k.name)?.file;
        if (!k.dir && asImage(file)) await addImage(file);
        else refs.push({ path: k.path, name: k.name, kind: k.dir ? 'folder' : 'file' });
      }
      return { images, refs, errors };
    }
  }

  const batch = batchId();
  const located = [];
  for (const { file, entry } of picked) {
    const isDir = Boolean(entry?.isDirectory);
    const real = file ? desktopPath(file) : '';
    if (real) {
      if (!isDir && asImage(file)) await addImage(file);
      else located.push({ path: real, name: file.name, dir: isDir });
      continue;
    }
    try {
      if (isDir) {
        const ref = await copyFolder(entry, batch, errors);
        if (ref) refs.push(ref);
        continue;
      }
      if (!file) continue;
      if (asImage(file)) {
        await addImage(file);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        errors.push(`${file.name} is too large to copy in (limit 60MB). ${PASTE_INSTEAD}`);
        continue;
      }
      const name = file.name || 'pasted file';
      const up = await api.uploadAttachment(batch, name, file);
      refs.push({ path: up.path, name, kind: 'file', copy: true });
    } catch (err) {
      errors.push(err.message);
    }
  }
  if (located.length) {
    let kinds = [];
    try {
      kinds = (await api.fileKinds(located.map((l) => l.path))).files || [];
    } catch {
      /* the page's own guess stands */
    }
    for (const l of located) {
      const k = kinds.find((x) => x.path === l.path);
      refs.push({ path: l.path, name: l.name, kind: (k ? k.dir : l.dir) ? 'folder' : 'file' });
    }
  }
  return { images, refs, errors };
}

/** The message as it is sent: the text, then where the attached files and folders are. */
export function withRefs(text, refs) {
  if (!refs.length) return text;
  const lines = refs.map((r) => `- ${r.kind}: ${r.path}${r.copy ? ' (a copy made for this message)' : ''}`);
  return `${text || ''}${text ? '\n\n' : ''}Attached from this computer (open them with your tools when you need them):\n${lines.join('\n')}`;
}

/**
 * The attachments of one message box: paste, drop and pick handlers, what is attached so far, and
 * the text to send.
 */
export function useAttachments({ wantImages = true } = {}) {
  const [images, setImages] = useState([]);
  const [refs, setRefs] = useState([]);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(null);

  const add = useCallback(
    async (picked, opts = {}) => {
      setError(null);
      setWorking(true);
      try {
        const got = await resolveAttachments(picked, { wantImages, ...opts });
        if (got.images.length) setImages((prev) => [...prev, ...got.images]);
        if (got.refs.length) setRefs((prev) => [...prev, ...got.refs.filter((r) => !prev.some((x) => x.path === r.path))]);
        if (got.errors.length) setError(got.errors.join(' '));
      } catch (err) {
        setError(err.message);
      } finally {
        setWorking(false);
      }
    },
    [wantImages],
  );

  const onPaste = useCallback(
    (e) => {
      const data = e.clipboardData;
      // Text pastes as text. (Office programs also put a picture of the text on the clipboard:
      // the words are what was meant.)
      if (!data || [...(data.types || [])].includes('text/plain')) return;
      const picked = capture(data);
      if (picked.length) e.preventDefault();
      add(picked, { fromClipboard: true });
    },
    [add],
  );

  const onDrop = useCallback(
    (e) => {
      e.preventDefault();
      add(capture(e.dataTransfer));
    },
    [add],
  );

  const onPick = useCallback((fileList) => add([...fileList].map((file) => ({ file, entry: null }))), [add]);

  return {
    images,
    refs,
    working,
    error,
    count: images.length + refs.length,
    onPaste,
    onDrop,
    onPick,
    removeImage: (i) => setImages((prev) => prev.filter((_, j) => j !== i)),
    removeRef: (i) => setRefs((prev) => prev.filter((_, j) => j !== i)),
    clear: () => {
      setImages([]);
      setRefs([]);
      setError(null);
    },
    textWith: (text) => withRefs(text, refs),
    payloadImages: () => images.map(({ mediaType, data }) => ({ mediaType, data })),
  };
}
