import type { Board, CanvasItem, Job, Result } from '@aigc/shared';
import { CVS_W, cvsItemH, cvsItemW, uid } from '@aigc/shared';

export function placeResults(board: Board, job: Job, results: Result[]): Board {
  const existing = board.items.filter((item) => item.kind !== 'group');
  const anchor = existing.find((item) => item.id === job.fromCvsId) ?? job.refs
    .map((ref) => existing.find((item) => (ref.rid && ref.rid === item.rid) || item.src === ref.src))
    .find(Boolean);
  const gap = 28;
  const generated = results.map((result): CanvasItem => {
    const [width, height] = result.ratio.split(':').map(Number);
    return {
      id: uid('c'), kind: 'media', type: result.type, src: result.src, thumb: result.thumb,
      rid: result.id, t: result.title, dur: result.dur, seed: result.seed,
      x: 0, y: 0, w: CVS_W,
      ar: result.type !== 'audio' && width > 0 && height > 0 ? height / width : undefined,
    };
  });

  let x = existing.length ? Math.min(...existing.map((item) => item.x)) : 40;
  let y = existing.length ? Math.max(...existing.map((item) => item.y + cvsItemH(item))) + gap : 40;
  if (anchor) {
    x = anchor.x + cvsItemW(anchor) + gap;
    y = anchor.y;
    const rowHeight = Math.max(...generated.map(cvsItemH));
    for (const item of existing) {
      if (item.y < y + rowHeight + gap && item.y + cvsItemH(item) > y - gap) {
        x = Math.max(x, item.x + cvsItemW(item) + gap);
      }
    }
  }
  for (const item of generated) {
    item.x = Math.round(x);
    item.y = Math.round(y);
    x += cvsItemW(item) + gap;
  }
  return {
    ...board,
    items: [...board.items, ...generated],
    links: anchor ? [...board.links, ...generated.map((item) => ({ id: uid('L'), from: anchor.id, to: item.id }))] : board.links,
  };
}
