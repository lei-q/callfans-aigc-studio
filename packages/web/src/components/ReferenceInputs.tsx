import { useState } from 'react';
import type { ModelInfo } from '@aigc/shared';
import { planVideoRefs } from '@aigc/shared';
import { setState, useStore } from '../store';
import { addRefItem, cycleRef, moveRef, openDrawer, refLimit, removeRef, uploadRefs } from '../store/actions';
import { Icon } from './common';

const ORDER_MIME = 'application/x-aigc-reference-index';

export function ReferenceInputs({ model }: { model: ModelInfo }) {
  const type = useStore((s) => s.type);
  const refs = useStore((s) => s.refs[s.type]);
  const video = useStore((s) => s.params.video);
  const canvasDrop = useStore((s) => s.refDropHot);
  const [fileDrop, setFileDrop] = useState(false);
  const [over, setOver] = useState<number | null>(null);
  const plan = type === 'video' ? planVideoRefs(refs, video, model) : null;
  const enabled = video.firstFrame !== false || !!video.videoRefMode;
  const capacity = refLimit(type);
  const blockedVideo = model.usageBilling && refs.some((ref) => ref.kind === 'video');
  return (
    <div
      className={`field-block ref-block ${canvasDrop || fileDrop ? 'hot' : ''}`}
      data-ref-drop
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files') && !event.dataTransfer.types.includes('text/x-aigc-rid')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setFileDrop(true);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFileDrop(false);
      }}
      onDrop={(event) => {
        setFileDrop(false);
        const files = Array.from(event.dataTransfer.files);
        const rid = event.dataTransfer.getData('text/x-aigc-rid');
        if (!files.length && !rid) return;
        event.preventDefault();
        if (files.length) void uploadRefs(files, type);
        else addRefItem(rid);
      }}
    >
      <div className="field-head">
        <span className="field-label"><Icon name="upload" />参考素材</span>
        <span className="field-hint">{refs.length} / {capacity} · 可从电脑拖入，拖动缩略图排序</span>
      </div>
      {plan && (
        <div className="opt-pills ref-modes" aria-label="视频参考方式">
          {([
            ['frames', plan.profile.frames === 2 ? '首尾帧' : '首帧', plan.profile.frames > 0],
            ['reference', '多素材参考', plan.profile.total > 0],
            ['text', '仅提示词', true],
          ] as const).filter(([, , show]) => show).map(([mode, label]) => {
            const active = mode === 'text' ? !enabled : enabled && plan.mode === mode;
            return <button key={mode} type="button" aria-pressed={active} className={`opt-pill ${active ? 'on' : ''}`} onClick={() => setState((s) => {
              s.params.video.firstFrame = mode !== 'text';
              s.params.video.videoRefMode = mode === 'text' ? undefined : mode;
            })}>{label}</button>;
          })}
        </div>
      )}
      <div className="ref-row">
        {refs.map((ref, index) => {
          const role = plan?.items[index]?.role;
          const label = !plan ? ref.w.toFixed(2) : !enabled ? '未使用' : role === 'first_frame' ? '首帧' : role === 'last_frame' ? '尾帧' : ref.kind === 'video' ? '参考视频' : '参考图';
          return (
            <div
              key={ref.src}
              className={`ref-thumb ${over === index ? 'ref-reorder-over' : ''}`}
              title={ref.t || '拖动调整顺序'}
              draggable
              onClick={() => !plan && cycleRef(index)}
              onDragStart={(event) => {
                event.dataTransfer.setData(ORDER_MIME, String(index));
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes(ORDER_MIME)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setOver(index);
              }}
              onDragEnd={() => setOver(null)}
              onDragLeave={() => setOver(null)}
              onDrop={(event) => {
                const from = event.dataTransfer.getData(ORDER_MIME);
                if (!from) return;
                event.preventDefault();
                event.stopPropagation();
                moveRef(Number(from), index);
                setOver(null);
              }}
            >
              {ref.kind === 'video' ? <video src={ref.src} preload="metadata" muted /> : <img src={ref.src} alt={ref.t || '参考图片'} draggable={false} />}
              <span className="rf-weight">{label}</span>
              {ref.from === 'anchor' && <span className="rf-from">基准</span>}
              <button type="button" className="rf-x" aria-label={`移除参考素材 ${index + 1}`} onClick={(event) => {
                event.stopPropagation();
                removeRef(index);
              }}><Icon name="x" /></button>
            </div>
          );
        })}
        {refs.length < capacity && <button className="ref-add" title="添加参考素材" onClick={() => openDrawer('ref-add')}><Icon name="plus" /></button>}
      </div>
      {plan?.error && <div className="ref-note" role="status">{plan.error}</div>}
      {plan && !plan.error && blockedVideo && enabled && <div className="ref-note" role="status">平台网关尚未开放参考视频提交，当前可以使用参考图片。</div>}
      {plan && !plan.error && !blockedVideo && enabled && plan.mode === 'reference' && (
        <div className="ref-note">当前模型最多接收 {plan.profile.images} 张图、{plan.profile.videos} 段视频，合计 {plan.profile.total} 项。</div>
      )}
      {!plan && model.channel === 'direct' && model.maxInputImages === 0 && <div className="ref-note">当前模型不使用参考图片。</div>}
    </div>
  );
}
