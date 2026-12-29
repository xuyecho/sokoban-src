// sokoban-bot: a push-optimal Sokoban solver.
//
// Written for sets of generated levels made of independent rooms off a
// hallway, but correct on any Sokoban level it can finish within its
// (deterministic, work-counted) budget.
//
// Approach
// --------
// 1. Room decomposition. Squares on the player's own row that can never
//    hold a box on its way to a goal ("dead" squares, found by pulling
//    boxes backwards from the goals over open floor) cut the hallway out
//    of the board. The connected floor components that remain each hold
//    some boxes and the same number of goals; a box can never usefully
//    leave its component (crossing into the hallway strands it on dead
//    squares), so a level is the sum of its rooms and the rooms can be
//    solved one at a time, each push-optimally, with the other rooms'
//    boxes standing as walls. If a level does not split this way, the
//    whole level is solved as a single problem instead.
// 2. Push search. Each room is solved by A* over pushes (not steps):
//    a state is the sorted box squares plus the player's reachable
//    region (named by its lowest square). The cost of a state is its
//    pushes so far; the estimate is a minimum-cost bipartite matching
//    between boxes and goals, where the box-to-goal cost is the true
//    single-box push distance (a reverse pull search that ignores the
//    other boxes). That estimate never overestimates and changes by at
//    most one per push, so the first solved state A* removes from its
//    queue is push-optimal.
// 3. Deadlock pruning, both safe (neither can prune a solvable state):
//    a box pushed onto a dead square is dropped, and a push that
//    completes a frozen 2x2 block of walls and boxes with a box off its
//    goal is dropped.
// 4. Determinism: the budget is a count of expanded states, never the
//    clock; every tie is broken by insertion order; nothing is read
//    but the level files. Two runs write the same bytes.
//
// The player's walks between pushes are shortest paths recomputed
// during reconstruction, so a finished solution is the push sequence
// with a shortest walk before each push.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Expanded-state budget for one search (a room, or a whole level). */
const MAX_EXPANSIONS = 2_000_000;

/** Directions: dx, dy, walk letter, push letter. Fixed order = tie order. */
const DIRS: [number, number, string, string][] = [
  [0, -1, 'u', 'U'],
  [0, 1, 'd', 'D'],
  [-1, 0, 'l', 'L'],
  [1, 0, 'r', 'R'],
];

interface Level {
  w: number;
  h: number;
  wall: Uint8Array;
  goals: number[];
  boxes: number[];
  player: number;
}

function parseLevel(text: string): Level {
  const rows = text.split('\n').filter((r) => r.length > 0);
  const h = rows.length;
  const w = Math.max(...rows.map((r) => r.length));
  const wall = new Uint8Array(w * h).fill(1);
  const goals: number[] = [];
  const boxes: number[] = [];
  let player = -1;
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const ch = row[x]!;
      const i = y * w + x;
      if (ch === '#') continue;
      wall[i] = 0;
      if (ch === '.' || ch === '*' || ch === '+') goals.push(i);
      if (ch === '$' || ch === '*') boxes.push(i);
      if (ch === '@' || ch === '+') player = i;
    }
  });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) wall[y * w + x] = 1;
    }
  }
  boxes.sort((a, b) => a - b);
  goals.sort((a, b) => a - b);
  return { w, h, wall, goals, boxes, player };
}

/**
 * For every goal, the fewest pushes that bring one box from any square
 * to that goal, ignoring the other boxes: a reverse (pull) search.
 * dist[goalIndex][square], -1 where a box there can never reach it.
 * A forward push moves a box from b to b + d with the player standing
 * on b - d, so in reverse a box on t came from t - d with the player
 * standing on t - 2d; both of those squares must be open.
 */
function pushDistances(wall: Uint8Array, w: number, goals: number[]): Int16Array[] {
  const size = wall.length;
  return goals.map((goal) => {
    const dist = new Int16Array(size).fill(-1);
    dist[goal] = 0;
    const queue = [goal];
    for (let qi = 0; qi < queue.length; qi++) {
      const t = queue[qi]!;
      for (const [dx, dy] of DIRS) {
        const d = dy * w + dx;
        const prev = t - d;
        const stand = t - 2 * d;
        if (prev < 0 || prev >= size || stand < 0 || stand >= size) continue;
        if (wall[prev] || wall[stand] || dist[prev] !== -1) continue;
        dist[prev] = dist[t]! + 1;
        queue.push(prev);
      }
    }
    return dist;
  });
}

/** Flood fill of the squares the player reaches; returns the region's lowest square and fills `seen` with `stamp`. */
function floodRegion(
  wall: Uint8Array,
  w: number,
  occupied: Uint8Array,
  from: number,
  seen: Int32Array,
  stamp: number,
  stack: Int32Array,
): number {
  let low = from;
  let n = 0;
  stack[n++] = from;
  seen[from] = stamp;
  while (n > 0) {
    const p = stack[--n]!;
    if (p < low) low = p;
    const neighbours = [p - w, p + w, p - 1, p + 1];
    for (const q of neighbours) {
      if (q < 0 || q >= wall.length) continue;
      if (wall[q] === 0 && occupied[q] === 0 && seen[q] !== stamp) {
        seen[q] = stamp;
        stack[n++] = q;
      }
    }
  }
  return low;
}

/** Shortest walk from `from` to `to` avoiding walls and boxes, as lower-case letters ('' when already there). */
function walkPath(
  wall: Uint8Array,
  w: number,
  occupied: Uint8Array,
  from: number,
  to: number,
): string {
  if (from === to) return '';
  const size = wall.length;
  const prev = new Int32Array(size).fill(-1);
  const how = new Array<string>(size).fill('');
  const queue = [from];
  prev[from] = from;
  for (let qi = 0; qi < queue.length; qi++) {
    const p = queue[qi]!;
    if (p === to) break;
    for (const [dx, dy, letter] of DIRS) {
      const q = p + dy * w + dx;
      if (q < 0 || q >= size || wall[q] || occupied[q] || prev[q] !== -1) continue;
      prev[q] = p;
      how[q] = letter;
      queue.push(q);
    }
  }
  if (prev[to] === -1) return '';
  let s = '';
  for (let p = to; p !== from; p = prev[p]!) s = how[p] + s;
  return s;
}

interface SubProblem {
  wall: Uint8Array;
  w: number;
  goals: number[];
  boxes: number[];
  player: number;
}

/**
 * Push-optimal solution of one sub-problem by A* over pushes, or null
 * when the budget runs out first. Returns the full move string.
 */
function solvePushAStar(sub: SubProblem): { pushes: number; moves: string } | null {
  const { wall, w, goals } = sub;
  const size = wall.length;
  const goalSet = new Uint8Array(size);
  for (const g of goals) goalSet[g] = 1;
  const dists = pushDistances(wall, w, goals);
  const live = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    for (const d of dists) if (d[i]! >= 0) { live[i] = 1; break; }
  }
  if (sub.boxes.some((b) => !live[b])) return null;

  const n = sub.boxes.length;
  const useMatching = n <= 9;
  const hCache = new Map<string, number>();
  const heuristic = (boxes: number[]): number => {
    const ck = boxes.join(',');
    const hit = hCache.get(ck);
    if (hit !== undefined) return hit;
    let value: number;
    if (!useMatching) {
      // Sum of each box's nearest-goal push distance (admissible).
      value = 0;
      for (const b of boxes) {
        let best = Infinity;
        for (const d of dists) if (d[b]! >= 0 && d[b]! < best) best = d[b]!;
        if (best === Infinity) { value = Infinity; break; }
        value += best;
      }
    } else {
      // Minimum-cost bipartite matching by DP over goal subsets.
      const masks = 1 << n;
      const dp = new Float64Array(masks).fill(Infinity);
      dp[0] = 0;
      for (let mask = 0; mask < masks; mask++) {
        // boxes assigned so far = popcount(mask); box index bits is next
        let bits = 0;
        for (let m = mask; m; m &= m - 1) bits++;
        if (bits >= n || dp[mask] === Infinity) continue;
        const b = boxes[bits]!;
        for (let j = 0; j < n; j++) {
          if (mask & (1 << j)) continue;
          const c = dists[j]![b]!;
          if (c < 0) continue;
          const next = mask | (1 << j);
          if (dp[mask]! + c < dp[next]!) dp[next] = dp[mask]! + c;
        }
      }
      value = dp[masks - 1]!;
    }
    hCache.set(ck, value);
    return value;
  };

  const occupied = new Uint8Array(size);
  const seen = new Int32Array(size);
  // A second mark array for successor regions: computing a successor's
  // region must not overwrite the reach marks the current expansion is
  // still generating pushes from.
  const mark = new Int32Array(size);
  const stack = new Int32Array(size);
  let stamp = 0;
  const regionOf = (boxes: number[], player: number): number => {
    for (const b of boxes) occupied[b] = 1;
    const low = floodRegion(wall, w, occupied, player, seen, ++stamp, stack);
    for (const b of boxes) occupied[b] = 0;
    return low;
  };
  const keyOf = (boxes: number[], low: number): string =>
    low + '|' + String.fromCharCode(...boxes);

  const solved = (boxes: number[]): boolean => boxes.every((b) => goalSet[b] === 1);

  // State store.
  const sBoxes: number[][] = [sub.boxes.slice()];
  const sPlayer: number[] = [sub.player];
  const sG: number[] = [0];
  const sParent: number[] = [-1];
  const sPushBox: number[] = [-1]; // the box square before the push that made this state
  const sPushDir: number[] = [-1]; // DIRS index of that push
  const bestG = new Map<string, number>();
  bestG.set(keyOf(sub.boxes, regionOf(sub.boxes, sub.player)), 0);

  // Binary heap on (f, then larger g, then insertion order).
  interface HeapEntry { f: number; g: number; order: number; state: number }
  const heap: HeapEntry[] = [];
  let orderCounter = 0;
  const less = (a: HeapEntry, b: HeapEntry): boolean =>
    a.f < b.f || (a.f === b.f && (a.g > b.g || (a.g === b.g && a.order < b.order)));
  const heapPush = (e: HeapEntry): void => {
    let i = heap.length;
    heap.push(e);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i]!, heap[p]!)) break;
      [heap[i], heap[p]] = [heap[p]!, heap[i]!];
      i = p;
    }
  };
  const heapPop = (): HeapEntry => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0; ; ) {
        let c = 2 * i + 1;
        if (c >= heap.length) break;
        if (c + 1 < heap.length && less(heap[c + 1]!, heap[c]!)) c++;
        if (!less(heap[c]!, heap[i]!)) break;
        [heap[i], heap[c]] = [heap[c]!, heap[i]!];
        i = c;
      }
    }
    return top;
  };

  const h0 = heuristic(sub.boxes);
  if (h0 === Infinity) return null;
  heapPush({ f: h0, g: 0, order: orderCounter++, state: 0 });
  let found = solved(sub.boxes) ? 0 : -1;
  let expansions = 0;

  while (heap.length > 0 && found < 0) {
    const { g, state } = heapPop();
    const boxes = sBoxes[state]!;
    if (g !== sG[state]) continue;
    if (solved(boxes)) { found = state; break; }
    if (++expansions > MAX_EXPANSIONS) return null;

    for (const b of boxes) occupied[b] = 1;
    floodRegion(wall, w, occupied, sPlayer[state]!, seen, ++stamp, stack);
    const reachStamp = stamp;

    for (let bi = 0; bi < boxes.length; bi++) {
      const b = boxes[bi]!;
      for (let di = 0; di < 4; di++) {
        const [dx, dy] = DIRS[di]!;
        const d = dy * w + dx;
        const stand = b - d;
        const target = b + d;
        if (seen[stand] !== reachStamp) continue;
        if (target < 0 || target >= size || wall[target] || occupied[target]) continue;
        if (!live[target]) continue;

        // Frozen 2x2 check around the pushed box.
        occupied[b] = 0;
        occupied[target] = 1;
        let frozen = false;
        for (const a of [target, target - 1, target - w, target - w - 1]) {
          const cells = [a, a + 1, a + w, a + w + 1];
          if (cells.some((c) => c < 0 || c >= size)) continue;
          if (!cells.every((c) => wall[c] === 1 || occupied[c] === 1)) continue;
          if (cells.some((c) => occupied[c] === 1 && goalSet[c] === 0)) { frozen = true; break; }
        }
        if (frozen) { occupied[target] = 0; occupied[b] = 1; continue; }

        const next = boxes.slice();
        next[bi] = target;
        next.sort((x, y) => x - y);
        const low = floodRegion(wall, w, occupied, b, mark, ++stamp, stack);
        occupied[target] = 0;
        occupied[b] = 1;
        if (low < 0) continue;

        const h = heuristic(next);
        if (h === Infinity) continue;
        const ng = g + 1;
        const key = keyOf(next, low);
        const known = bestG.get(key);
        if (known !== undefined && known <= ng) continue;
        bestG.set(key, ng);
        const id = sBoxes.length;
        sBoxes.push(next);
        sPlayer.push(b); // after the push the player stands where the box was
        sG.push(ng);
        sParent.push(state);
        sPushBox.push(b);
        sPushDir.push(di);
        heapPush({ f: ng + h, g: ng, order: orderCounter++, state: id });
      }
    }
    for (const b of boxes) occupied[b] = 0;
  }

  if (found < 0) return null;

  // Reconstruct: replay the push chain, walking the player to each
  // push's standing square with a shortest walk.
  const chain: number[] = [];
  for (let s = found; s > 0; s = sParent[s]!) chain.push(s);
  chain.reverse();
  let moves = '';
  let player = sub.player;
  let boxes = sub.boxes.slice();
  for (const s of chain) {
    const from = sPushBox[s]!;
    const di = sPushDir[s]!;
    const [dx, dy, , pushLetter] = DIRS[di]!;
    const d = dy * w + dx;
    for (const b of boxes) occupied[b] = 1;
    moves += walkPath(wall, w, occupied, player, from - d);
    for (const b of boxes) occupied[b] = 0;
    moves += pushLetter;
    player = from;
    boxes = sBoxes[s]!.slice();
  }
  return { pushes: chain.length, moves };
}

/**
 * Split a level into rooms: cut the dead squares of the player's row,
 * flood the rest, and keep the components that hold boxes. Returns
 * null when the level is not a clean set of rooms.
 */
function roomsOf(level: Level): { boxes: number[]; goals: number[] }[] | null {
  const { w, wall, goals, boxes, player } = level;
  const dists = pushDistances(wall, w, goals);
  const live = new Uint8Array(wall.length);
  for (let i = 0; i < wall.length; i++) {
    for (const d of dists) if (d[i]! >= 0) { live[i] = 1; break; }
  }
  const row = Math.floor(player / w);
  const cut = new Uint8Array(wall.length);
  for (let i = row * w; i < (row + 1) * w; i++) {
    if (!wall[i] && !live[i]) cut[i] = 1;
  }
  if (boxes.some((b) => cut[b] === 1)) return null;
  const part = new Int32Array(wall.length).fill(-1);
  const rooms: { squares: number[]; boxes: number[]; goals: number[] }[] = [];
  const stack: number[] = [];
  for (let s = 0; s < wall.length; s++) {
    if (wall[s] || cut[s] || part[s] >= 0) continue;
    const squares: number[] = [];
    part[s] = rooms.length;
    stack.push(s);
    while (stack.length > 0) {
      const p = stack.pop()!;
      squares.push(p);
      for (const q of [p - w, p + w, p - 1, p + 1]) {
        if (q < 0 || q >= wall.length || wall[q] || cut[q] || part[q] >= 0) continue;
        part[q] = rooms.length;
        stack.push(q);
      }
    }
    rooms.push({ squares, boxes: [], goals: [] });
  }
  for (const b of boxes) {
    if (part[b]! < 0) return null;
    rooms[part[b]!]!.boxes.push(b);
  }
  for (const g of goals) {
    if (part[g]! < 0) return null;
    rooms[part[g]!]!.goals.push(g);
  }
  if (rooms.some((r) => r.boxes.length !== r.goals.length)) return null;
  return rooms.filter((r) => r.boxes.length > 0);
}

/** Replay a move string on a level; true when it legally solves it. */
function replaySolves(level: Level, moves: string): boolean {
  const { w, wall } = level;
  const boxes = new Set(level.boxes);
  let player = level.player;
  for (const ch of moves) {
    const lower = ch.toLowerCase();
    const dir = DIRS.find(([, , letter]) => letter === lower);
    if (!dir) return false;
    const d = dir[1] * w + dir[0];
    const next = player + d;
    if (wall[next]) return false;
    if (boxes.has(next)) {
      const beyond = next + d;
      if (wall[beyond] || boxes.has(beyond)) return false;
      boxes.delete(next);
      boxes.add(beyond);
    }
    player = next;
  }
  return level.goals.every((g) => boxes.has(g));
}

function solveLevel(level: Level): string {
  const rooms = roomsOf(level);
  if (rooms !== null && rooms.length > 0) {
    // Solve room by room; the other rooms' boxes (their goals once
    // that room is done) stand as walls.
    const done = new Array<boolean>(rooms.length).fill(false);
    let player = level.player;
    let moves = '';
    let pushes = 0;
    let ok = true;
    for (let ri = 0; ri < rooms.length; ri++) {
      const room = rooms[ri]!;
      const wall = level.wall.slice();
      for (let oj = 0; oj < rooms.length; oj++) {
        if (oj === ri) continue;
        const blockers = done[oj] ? rooms[oj]!.goals : rooms[oj]!.boxes;
        for (const b of blockers) wall[b] = 1;
      }
      const sub: SubProblem = {
        wall,
        w: level.w,
        goals: room.goals.slice().sort((a, b) => a - b),
        boxes: room.boxes.slice().sort((a, b) => a - b),
        player,
      };
      const solvedRoom = solvePushAStar(sub);
      if (solvedRoom === null) { ok = false; break; }
      moves += solvedRoom.moves;
      pushes += solvedRoom.pushes;
      // Advance the player over the room's moves on the real board.
      let p = player;
      for (const ch of solvedRoom.moves) {
        const lower = ch.toLowerCase();
        const dir = DIRS.find(([, , letter]) => letter === lower)!;
        p += dir[1] * level.w + dir[0];
      }
      player = p;
      done[ri] = true;
    }
    void pushes;
    if (ok && replaySolves(level, moves)) return moves;
  }
  // Fallback: the whole level as one problem.
  const whole = solvePushAStar({
    wall: level.wall,
    w: level.w,
    goals: level.goals,
    boxes: level.boxes,
    player: level.player,
  });
  if (whole !== null && replaySolves(level, whole.moves)) return whole.moves;
  return '';
}

for (const id of readdirSync(I).sort()) {
  const level = parseLevel(readFileSync(join(I, id, 'level.txt'), 'utf8'));
  const moves = solveLevel(level);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), `${moves}\n`);
}
