import type { Board } from '@aigc/shared';

type BoardContent = Pick<Board, 'items' | 'links'>;
const equal = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

function mergeById<T extends { id: string }>(base: T[], edited: T[], remote: T[]) {
  const previous = new Map(base.map((item) => [item.id, item]));
  const latest = new Map(remote.map((item) => [item.id, item]));
  const editedIds = new Set(edited.map((item) => item.id));
  const kept = edited.flatMap((item) => {
    if (!equal(previous.get(item.id), item)) return [item];
    const value = latest.get(item.id);
    return value ? [value] : [];
  });
  return kept.concat(remote.filter((item) => !previous.has(item.id) && !editedIds.has(item.id)));
}

function visibleLinks(items: Board['items'], links: Board['links']) {
  const ids = new Set(items.map(({ id }) => id));
  return links.filter(({ from, to }) => ids.has(from) && ids.has(to));
}

/** 保留本地写入，并吸收保存期间服务端新增的生成产出。 */
export function rebaseBoard(base: Board, edited: Board, remote: Board): Board {
  const items = mergeById(base.items, edited.items, remote.items);
  const anchor = equal(base.anchor, edited.anchor) ? remote.anchor : edited.anchor;
  return {
    ...remote,
    items,
    links: visibleLinks(items, mergeById(base.links, edited.links, remote.links)),
    view: equal(base.view, edited.view) ? remote.view : edited.view,
    anchor: anchor && items.some(({ id }) => id === anchor.cvsId) ? anchor : null,
  };
}

export const snapOf = (board: BoardContent) => JSON.stringify({ i: board.items, l: board.links });

/** 后台生成不是用户编辑。撤销之前的操作时，仍保留刚生成的图。 */
export function includeInHistory(snapshot: string, additions: BoardContent) {
  const state = JSON.parse(snapshot) as { i: Board['items']; l: Board['links'] };
  const ids = new Set(state.i.map(({ id }) => id));
  const linkIds = new Set(state.l.map(({ id }) => id));
  const items = [...state.i, ...additions.items.filter(({ id }) => !ids.has(id))];
  const links = visibleLinks(items, [...state.l, ...additions.links.filter(({ id }) => !linkIds.has(id))]);
  return snapOf({ items, links });
}
