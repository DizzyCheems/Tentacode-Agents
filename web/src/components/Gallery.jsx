import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, imageUrl } from '../lib/api';
import { dimensions, humanBytes, providerMeta, relativeTime } from '../lib/format';
import Icon from './Icon';

const PAGE_SIZE = 60;

/**
 * Grid of every image occurrence matching the current filters.
 *
 * Rows are one-per-occurrence (the same bytes attached in two sessions appear
 * twice); tiles for images that appear in more than one place are badged.
 * Images are lazy-loaded by the browser, so a large result set stays responsive
 * without needing server-side thumbnails.
 */
export default function Gallery({ selectedFolder, selectedSession, selectedProvider, refreshToken, onOpen }) {
  const [images, setImages] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const [sort, setSort] = useState('newest');
  const [mediaType, setMediaType] = useState('');
  const [search, setSearch] = useState('');
  const [dedupe, setDedupe] = useState(false);

  const requestId = useRef(0);

  const filters = useMemo(
    () => ({
      folder: selectedFolder || undefined,
      sessionId: selectedSession || undefined,
      provider: selectedProvider || undefined,
      sort,
      mediaType: mediaType || undefined,
      search: search || undefined,
    }),
    [selectedFolder, selectedSession, selectedProvider, sort, mediaType, search],
  );

  const load = useCallback(
    async (offset) => {
      const id = ++requestId.current;
      if (offset === 0) setLoading(true);
      else setLoadingMore(true);
      setError(null);

      try {
        const data = await api.images({ ...filters, limit: PAGE_SIZE, offset });
        // Ignore responses from superseded requests (fast filter changes).
        if (id !== requestId.current) return;
        setTotal(data.total);
        setImages((prev) => (offset === 0 ? data.images : [...prev, ...data.images]));
      } catch (err) {
        if (id === requestId.current) setError(err.message);
      } finally {
        if (id === requestId.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [filters],
  );

  // Reload from the top whenever filters change or a live event invalidates us.
  useEffect(() => {
    load(0);
  }, [load, refreshToken]);

  const visible = useMemo(() => {
    if (!dedupe) return images;
    const seen = new Set();
    return images.filter((img) => {
      if (seen.has(img.hash)) return false;
      seen.add(img.hash);
      return true;
    });
  }, [images, dedupe]);

  const hasMore = images.length < total;

  return (
    <div className="gallery">
      <div className="gallery__toolbar">
        <input
          type="search"
          className="gallery__search"
          placeholder="Filter by session title, project, id…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select value={mediaType} onChange={(e) => setMediaType(e.target.value)} aria-label="Media type">
          <option value="">All types</option>
          <option value="image/png">PNG</option>
          <option value="image/jpeg">JPEG</option>
          <option value="image/webp">WebP</option>
        </select>
        <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort order">
          <option value="newest">Newest first</option>
          <option value="oldest">Oldest first</option>
          <option value="largest">Largest first</option>
          <option value="session">By session</option>
        </select>
        <label className="gallery__check">
          <input type="checkbox" checked={dedupe} onChange={(e) => setDedupe(e.target.checked)} />
          Hide duplicates
        </label>
        <span className="gallery__count">
          {total} image{total === 1 ? '' : 's'}
          {selectedSession && ' in this session'}
          {!selectedSession && selectedProvider && ` from ${providerMeta(selectedProvider).label}`}
          {!selectedSession && !selectedProvider && selectedFolder && ' in this folder'}
        </span>
      </div>

      {error && <div className="notice notice--error">Could not load images: {error}</div>}

      {loading && images.length === 0 ? (
        <div className="gallery__loading">
          <div className="spinner" />
          Loading images…
        </div>
      ) : total === 0 ? (
        <div className="empty">
          <span className="empty__icon">
            <Icon name="image" />
          </span>
          <h3>No images here yet</h3>
          <p>
            Nothing matched these filters. Try clearing the search, picking another folder, or running a
            rescan if you have attached images since the last one.
          </p>
        </div>
      ) : (
        <>
          <div className="grid">
            {visible.map((img, i) => (
              <Tile
                key={`${img.hash}-${img.sessionId}-${img.agentId || ''}-${img.line}-${img.blockIndex}`}
                image={img}
                index={i}
                onOpen={() => onOpen(visible, i)}
              />
            ))}
          </div>

          {hasMore && (
            <div className="gallery__more">
              <button className="btn" onClick={() => load(images.length)} disabled={loadingMore}>
                {loadingMore ? 'Loading…' : `Load ${Math.min(PAGE_SIZE, total - images.length)} more`}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Tile({ image, index, onOpen }) {
  const [failed, setFailed] = useState(false);
  const meta = providerMeta(image.provider);

  return (
    <button
      className="tile fade-in"
      style={{ '--i': index % 12 }}
      onClick={() => onOpen(image)}
      title={image.sessionTitle || image.sessionId}
    >
      <div className="tile__frame">
        {failed ? (
          <div className="tile__broken">unavailable</div>
        ) : (
          <img
            src={imageUrl(image.hash)}
            alt={image.sessionTitle || 'session image'}
            loading="lazy"
            decoding="async"
            onError={() => setFailed(true)}
          />
        )}
        {image.refCount > 1 && <span className="tile__badge" title={`Appears in ${image.refCount} places`}>×{image.refCount}</span>}
      </div>
      <div className="tile__info">
        <span className="tile__title">{image.sessionTitle || image.sessionId.slice(0, 8)}</span>
        <span className="tile__meta">
          {image.provider && (
            <span className="ptag" title={`Served by ${meta.label}`}>
              <span className="ptag__glyph" aria-hidden="true">
                {meta.glyph}
              </span>
            </span>
          )}
          {dimensions(image.width, image.height) && <span>{dimensions(image.width, image.height)}</span>}
          <span>{humanBytes(image.bytes)}</span>
          <span>{relativeTime(image.ts)}</span>
        </span>
      </div>
    </button>
  );
}
