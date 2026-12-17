import React, { useCallback, useEffect, useState } from 'react';
import { absoluteTime, dimensions, humanBytes, providerLabel, providerMeta } from '../lib/format';
import { imageUrl } from '../lib/api';
import Icon from './Icon';

/** How long the pop-out animation runs before the modal is actually unmounted. */
const EXIT_MS = 180;

/**
 * Full-screen image viewer with keyboard navigation.
 * Arrow keys / j / k move between images, Esc closes.
 *
 * Closing runs in two steps: `closing` flips on so the pop-out animation can
 * play, and only after it finishes does the parent unmount the modal. Without
 * that, the dialog would vanish instantly instead of animating away.
 */
export default function Lightbox({ images, index, onClose, onNavigate }) {
  const [closing, setClosing] = useState(false);
  const image = images[index];

  const requestClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    setTimeout(onClose, EXIT_MS);
  }, [closing, onClose]);

  const next = useCallback(() => {
    if (index < images.length - 1) onNavigate(index + 1);
  }, [index, images.length, onNavigate]);

  const prev = useCallback(() => {
    if (index > 0) onNavigate(index - 1);
  }, [index, onNavigate]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') requestClose();
      else if (e.key === 'ArrowRight' || e.key === 'j') next();
      else if (e.key === 'ArrowLeft' || e.key === 'k') prev();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, prev, requestClose]);

  if (!image) return null;

  return (
    <div
      className={`lightbox${closing ? ' is-closing' : ''}`}
      onClick={requestClose}
      role="dialog"
      aria-modal="true"
    >
      <div className="lightbox__stage" onClick={(e) => e.stopPropagation()}>
        {/* Keyed on the hash so navigating re-runs the pop-in on the new image. */}
        <img
          key={image.hash}
          className="lightbox__img fade-in--flat"
          src={imageUrl(image.hash)}
          alt={image.sessionTitle || 'session image'}
        />

        <button
          className="lightbox__nav lightbox__nav--prev"
          onClick={prev}
          disabled={index === 0}
          aria-label="Previous image"
        >
          ‹
        </button>
        <button
          className="lightbox__nav lightbox__nav--next"
          onClick={next}
          disabled={index === images.length - 1}
          aria-label="Next image"
        >
          ›
        </button>

        <div className="lightbox__meta">
          <div className="lightbox__meta-main">
            <strong>{image.sessionTitle || image.sessionId}</strong>
            <span className="lightbox__counter">
              {index + 1} / {images.length}
            </span>
          </div>
          <div className="lightbox__meta-grid">
            {image.provider && (
              <Field
                label="Provider"
                value={`${providerMeta(image.provider).glyph} ${providerLabel(image.provider)}`}
              />
            )}
            <Field label="Captured" value={absoluteTime(image.ts)} />
            <Field label="Project" value={image.project} />
            <Field label="Session" value={image.sessionId} mono />
            {image.agentId && <Field label="Subagent" value={image.agentId} mono />}
            <Field label="Type" value={image.mediaType} />
            <Field label="Size" value={humanBytes(image.bytes)} />
            <Field label="Dimensions" value={dimensions(image.width, image.height) || 'unknown'} />
            <Field label="Also in" value={image.refCount > 1 ? `${image.refCount} places` : 'this place only'} />
          </div>
          <div className="lightbox__actions">
            <a className="btn btn--primary" href={imageUrl(image.hash, { download: true })} download>
              Download
            </a>
            <a className="btn" href={imageUrl(image.hash)} target="_blank" rel="noreferrer">
              Open original
            </a>
          </div>
        </div>
      </div>
      <button className="lightbox__close" onClick={requestClose} aria-label="Close">
        <Icon name="close" />
      </button>
    </div>
  );
}

function Field({ label, value, mono }) {
  if (!value) return null;
  return (
    <div className="field">
      <span className="field__label">{label}</span>
      <span className={`field__value${mono ? ' field__value--mono' : ''}`}>{value}</span>
    </div>
  );
}
