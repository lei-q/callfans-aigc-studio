import { useEffect, useRef, useState } from 'react';
import type { Result } from '@aigc/shared';
import { clamp } from '@aigc/shared';
import { Icon } from './common';

export function ImagePreview({ image, close }: { image: Result; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const change = (scale: number) => {
    const next = clamp(zoom * scale, 1, 8);
    setZoom(next);
    if (next === 1) setOffset({ x: 0, y: 0 });
  };

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  return (
    <dialog
      className="image-preview"
      ref={dialog}
      aria-label="图片预览"
      onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}
      onCancel={(event) => { event.preventDefault(); close(); }}
    >
      <div className="image-preview-toolbar">
        <strong className="name-text">{image.title}</strong>
        <span className="grow" />
        <button className="btn sm ghost" aria-label="缩小" onClick={() => change(1 / 1.25)}>−</button>
        <button className="btn sm ghost" aria-label="适应窗口" onClick={() => { setZoom(1); setOffset({ x: 0, y: 0 }); }}>{Math.round(zoom * 100)}%</button>
        <button className="btn sm ghost" aria-label="放大" onClick={() => change(1.25)}>+</button>
        <button className="icon-btn" aria-label="关闭图片预览" onClick={close}><Icon name="x" /></button>
      </div>
      <div
        className={`image-preview-stage ${zoom > 1 ? 'zoomed' : ''}`}
        onWheel={(event) => change(event.deltaY < 0 ? 1.15 : 1 / 1.15)}
        onPointerDown={(event) => {
          if (zoom <= 1 || event.button !== 0) return;
          drag.current = { x: event.clientX, y: event.clientY };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          const dx = event.clientX - drag.current.x;
          const dy = event.clientY - drag.current.y;
          drag.current = { x: event.clientX, y: event.clientY };
          setOffset((value) => ({ x: value.x + dx, y: value.y + dy }));
        }}
        onLostPointerCapture={() => { drag.current = null; }}
      >
        <img src={image.src} alt={image.title} draggable={false} style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})` }} />
      </div>
    </dialog>
  );
}
