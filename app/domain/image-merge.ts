/**
 * The image rules (WPAS-v2 5.1 and 5.4 Images), pure. Only images sync: video, external
 * video and 3D are SKIPPED. Images pair by content stamp (width, height, file size),
 * read at READY only, never by a cross-store URL. Alt text, a replaced file, the media
 * order and a variant's image are each decided like a single-value field: changed on one
 * side, that side wins; changed on both, newest by Product.updatedAt (ProductVariant
 * .updatedAt for a variant's image), except the media order, where the origin wins.
 */
import { newest } from "./product-merge";
import { otherSide, type Side } from "./sides";

export type MediaError = {
  code?: string | null;
  details?: string | null;
  message?: string | null;
};
/** A media node as SyncPilotProductMedia or SyncPilotMediaStatus returns it. */
export type MediaNode = {
  id: string;
  alt?: string | null;
  mediaContentType?: string | null;
  status?: string | null;
  mediaErrors?: MediaError[] | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  fileStatus?: string | null;
  fileErrors?: MediaError[] | null;
  image?: {
    url?: string | null;
    width?: number | null;
    height?: number | null;
    altText?: string | null;
  } | null;
  mimeType?: string | null;
  originalSource?: { fileSize?: number | null } | null;
};
export type Stamp = {
  width: number | null;
  height: number | null;
  fileSize: number | null;
};

/** The media node has a mediaContentType of IMAGE; anything else is SKIPPED. */
export const isImage = (node: Pick<MediaNode, "mediaContentType">) =>
  node.mediaContentType === "IMAGE";
/** MediaImage.image is null until READY. */
export const isReady = (node: MediaNode) =>
  node.status === "READY" && !!node.image?.url;

/** The content stamp, at READY only: a stamp read earlier is never compared. */
export function stampOf(node: MediaNode): Stamp | null {
  if (!isImage(node) || !isReady(node)) return null;
  return {
    width: node.image?.width ?? null,
    height: node.image?.height ?? null,
    fileSize: node.originalSource?.fileSize ?? null,
  };
}
const stampKey = (stamp: Stamp) =>
  JSON.stringify([stamp.width, stamp.height, stamp.fileSize]);
export function sameStamp(
  a: Stamp | null | undefined,
  b: Stamp | null | undefined,
) {
  return !!a && !!b && stampKey(a) === stampKey(b);
}
/** A stamp stored as JSON, or null when it is not one. */
export function stampFrom(value: unknown): Stamp | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  return {
    width: num(raw.width),
    height: num(raw.height),
    fileSize: num(raw.fileSize),
  };
}

/** Alt text: null equals empty. */
export const sameAlt = (
  a: string | null | undefined,
  b: string | null | undefined,
) => (a || null) === (b || null);

/** The first error code Shopify gave a failed image. */
export const mediaErrorCode = (node: MediaNode) =>
  node.mediaErrors?.find((error) => error.code)?.code ??
  node.fileErrors?.find((error) => error.code)?.code ??
  "UNKNOWN";

/**
 * Images pair by content stamp. A stamp shared by more than one image on a side pairs
 * min(n, m) of them, in position order: the same picture held twice is two images, and
 * only the surplus goes to the image step as new, so it is added once, never doubled.
 */
export function pairByStamp(
  a: readonly MediaNode[],
  b: readonly MediaNode[],
): Record<Side, MediaNode>[] {
  const group = (nodes: readonly MediaNode[]) => {
    const groups = new Map<string, MediaNode[]>();
    for (const node of nodes) {
      const stamp = stampOf(node);
      if (!stamp) continue;
      groups.set(stampKey(stamp), [...(groups.get(stampKey(stamp)) ?? []), node]);
    }
    return groups;
  };
  const groupsA = group(a),
    groupsB = group(b);
  const pairs: Record<Side, MediaNode>[] = [];
  for (const node of a) {
    const stamp = stampOf(node);
    if (!stamp) continue;
    const key = stampKey(stamp);
    const mine = groupsA.get(key) ?? [];
    const theirs = groupsB.get(key) ?? [];
    const index = mine.indexOf(node);
    if (index < theirs.length) pairs.push({ A: node, B: theirs[index] });
  }
  return pairs;
}

export type Decision<T> =
  | { kind: "none" }
  | { kind: "same-edit" }
  | {
      kind: "write";
      from: Side;
      to: Side;
      value: T;
      overwrite?: {
        winner: Side;
        tie: boolean;
        rule: "NEWEST" | "ORIGIN";
        times: Record<Side, string | null>;
      };
    };

/**
 * One value decided as 5.4 Decision decides a field. A side with no base counts as
 * changed. Both changed to different values: newest by the times given, equal or
 * unreadable times to the origin; with `originWins`, the origin side always.
 */
export function decide<T>(input: {
  base: Record<Side, T | undefined>;
  live: Record<Side, T>;
  same: (x: T, y: T) => boolean;
  updatedAt: Record<Side, string | null>;
  originSide: Side;
  originWins?: boolean;
}): Decision<T> {
  const { base, live, same } = input;
  const changed = (side: Side) =>
    base[side] === undefined || !same(live[side], base[side] as T);
  const changedA = changed("A"),
    changedB = changed("B");
  if (!changedA && !changedB) return { kind: "none" };
  if (changedA !== changedB) {
    const from: Side = changedA ? "A" : "B";
    return { kind: "write", from, to: otherSide(from), value: live[from] };
  }
  if (same(live.A, live.B)) return { kind: "same-edit" };
  const winner = input.originWins
    ? { side: input.originSide, tie: false }
    : newest(input.updatedAt, input.originSide);
  return {
    kind: "write",
    from: winner.side,
    to: otherSide(winner.side),
    value: live[winner.side],
    overwrite: {
      winner: winner.side,
      tie: winner.tie,
      rule: input.originWins ? "ORIGIN" : "NEWEST",
      times: input.updatedAt,
    },
  };
}

const sameList = (x: readonly string[], y: readonly string[]) =>
  x.length === y.length && x.every((item, index) => item === y[index]);

/**
 * Image order (5.4): the relative order of the rows present on both sides, against each
 * side's `mediaOrder` base. `live` and `base` are row ids in each side's order; only rows
 * found in all four lists are compared, so an image added since the base never reads
 * as a reorder. Changed on both sides: the origin's order wins, logged.
 */
export function decideOrder(input: {
  live: Record<Side, readonly string[]>;
  base: Record<Side, readonly string[]>;
  originSide: Side;
  updatedAt: Record<Side, string | null>;
}): Decision<string[]> {
  const common = new Set(
    input.live.A.filter(
      (id) =>
        input.live.B.includes(id) &&
        input.base.A.includes(id) &&
        input.base.B.includes(id),
    ),
  );
  const only = (list: readonly string[]) => list.filter((id) => common.has(id));
  return decide<string[]>({
    base: { A: only(input.base.A), B: only(input.base.B) },
    live: { A: only(input.live.A), B: only(input.live.B) },
    same: sameList,
    updatedAt: input.updatedAt,
    originSide: input.originSide,
    originWins: true,
  });
}

/**
 * The target's full media order with the given items in the given relative order, every
 * other item keeping its slot, and the moves that get there. Moves apply one after
 * another, each `newPosition` zero-based and evaluated after the moves before it, and an
 * item moves only when its position changes (productReorderMedia, MoveInput).
 */
export function reorderMoves(
  current: readonly string[],
  wanted: readonly string[],
) {
  const moving = new Set(wanted);
  const target: string[] = [];
  let next = 0;
  for (const id of current)
    target.push(moving.has(id) && next < wanted.length ? wanted[next++] : id);
  const working = [...current];
  const moves: { id: string; newPosition: string }[] = [];
  for (let index = 0; index < target.length; index++) {
    if (working[index] === target[index]) continue;
    const from = working.indexOf(target[index]);
    working.splice(from, 1);
    working.splice(index, 0, target[index]);
    moves.push({ id: target[index], newPosition: String(index) });
  }
  return { target, moves };
}

/**
 * The manual link's image bases (5.1): equal alt text is the base on both sides; alt
 * text that differs takes the loser's own value on the loser and the loser's value on
 * the winner, so the next pass sees a change on the winner's side only and writes it.
 */
export function linkAltBases(
  pair: Record<Side, MediaNode>,
  winner: Side,
): { base: Record<Side, string | null>; differs: boolean } {
  const loser = otherSide(winner);
  const live = { A: pair.A.alt ?? null, B: pair.B.alt ?? null };
  if (sameAlt(live.A, live.B)) return { base: live, differs: false };
  return {
    base: { [winner]: live[loser], [loser]: live[loser] } as Record<
      Side,
      string | null
    >,
    differs: true,
  };
}

/**
 * The manual link's media order bases: the loser's own order; the winner's own list with
 * its paired images put in the loser's relative order, so the winner's order crosses at
 * the next pass. `pairs` maps each paired row's gids.
 */
export function linkOrderBases(
  live: Record<Side, readonly string[]>,
  pairs: readonly Record<Side, string>[],
  winner: Side,
) {
  const loser = otherSide(winner);
  const toWinner = new Map(pairs.map((pair) => [pair[loser], pair[winner]]));
  const paired = new Set(pairs.map((pair) => pair[winner]));
  const loserOrder = live[loser]
    .map((gid) => toWinner.get(gid))
    .filter((gid): gid is string => !!gid);
  const { target } = reorderMoves(live[winner], loserOrder);
  const winnerRelative = live[winner].filter((gid) => paired.has(gid));
  return {
    base: {
      [winner]: target,
      [loser]: [...live[loser]],
    } as Record<Side, string[]>,
    differs: !sameList(winnerRelative, loserOrder),
  };
}
