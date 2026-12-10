/**
 * Find a cycle in a directed graph given as node -> successors. Returns the nodes of the
 * first cycle found, closed by repeating its first node, or `undefined` for an acyclic graph.
 * The walk keeps its own stack, so a long chain of nodes cannot overflow the call stack.
 */
export function findCycle(graph: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const state = new Map<string, 'visiting' | 'done'>();
  for (const root of graph.keys()) {
    if (state.has(root)) continue;
    state.set(root, 'visiting');
    const trail: string[] = [root];
    const cursors: number[] = [0];
    while (trail.length > 0) {
      const node = trail[trail.length - 1]!;
      const successors = graph.get(node) ?? [];
      const cursor = cursors[cursors.length - 1]!;
      if (cursor >= successors.length) {
        state.set(node, 'done');
        trail.pop();
        cursors.pop();
        continue;
      }
      cursors[cursors.length - 1] = cursor + 1;
      const next = successors[cursor]!;
      const nextState = state.get(next);
      if (nextState === 'visiting') return [...trail.slice(trail.indexOf(next)), next];
      if (nextState === undefined) {
        state.set(next, 'visiting');
        trail.push(next);
        cursors.push(0);
      }
    }
  }
  return undefined;
}
