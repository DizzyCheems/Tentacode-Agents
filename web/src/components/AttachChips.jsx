import React from 'react';
import Icon from './Icon';

/** What is attached to the message being written: pictures, files and folders, each removable. */
export default function AttachChips({ att }) {
  if (!att.count && !att.working) return null;
  return (
    <div className="composer__attachments">
      {att.images.map((img, i) => (
        <span className="attach" key={`i-${img.name}-${i}`}>
          <img className="attach__thumb" src={img.dataUrl} alt={img.name} />
          <span className="attach__name">{img.name}</span>
          <button className="attach__remove" onClick={() => att.removeImage(i)} aria-label={`Remove ${img.name}`} title="Remove">
            <Icon name="close" size={12} />
          </button>
        </span>
      ))}
      {att.refs.map((ref, i) => (
        <span
          className="attach attach--ref"
          key={`r-${ref.path}`}
          title={`${ref.path}${ref.copy ? `\nA copy made for this message${ref.count ? ` (${ref.count} files)` : ''}.` : '\nRead where it is: nothing is copied.'}`}
        >
          <span className="attach__icon">
            <Icon name={ref.kind === 'folder' ? 'folder' : 'description'} size={15} />
          </span>
          <span className="attach__name">
            {ref.name}
            {ref.kind === 'folder' ? '/' : ''}
          </span>
          <button className="attach__remove" onClick={() => att.removeRef(i)} aria-label={`Remove ${ref.name}`} title="Remove">
            <Icon name="close" size={12} />
          </button>
        </span>
      ))}
      {att.working && <span className="attach attach--working">reading what you attached…</span>}
    </div>
  );
}
