#!/usr/bin/env python3
"""Offline GraphPrint heavy-metric stand-in; consumes JSONL tokenized settled edges."""
import json, sys
from collections import defaultdict

def main():
    edges = [json.loads(line) for line in sys.stdin if line.strip()]
    adjacency = defaultdict(set)
    for e in edges:
        if e.get('status') != 'SETTLED': continue
        a, b = e['sourceAccount'], e['destinationAccount']
        adjacency[a].add(b); adjacency[b].add(a)
    seen, rows, components = set(), [], []
    for node in adjacency:
        if node in seen: continue
        stack, component = [node], []
        while stack:
            cur = stack.pop()
            if cur in seen: continue
            seen.add(cur); component.append(cur); stack.extend(adjacency[cur] - seen)
        components.append(component)
    core = {node: len(neighbors) for node, neighbors in adjacency.items()}
    remaining = set(core)
    k = 0
    while remaining:
        available = [node for node in remaining if core[node] <= k]
        if not available:
            k += 1; continue
        for node in available:
            remaining.remove(node)
            for neighbor in adjacency[node] & remaining:
                core[neighbor] = max(k, core[neighbor] - 1)
            core[node] = k
    pagerank = {node: 1 / max(1, len(adjacency)) for node in adjacency}
    n = max(1, len(adjacency))
    for _ in range(20):
        updated = {node: 0.15 / n for node in adjacency}
        dangling = sum(pagerank[node] for node in adjacency if not adjacency[node])
        for node, neighbors in adjacency.items():
            share = pagerank[node] / max(1, len(neighbors))
            for neighbor in neighbors: updated[neighbor] += 0.85 * share
        for node in updated: updated[node] += 0.85 * dangling / n
        pagerank = updated
    component_size = {node: len(c) for c in components for node in c}
    edge_count = sum(len(neighbors) for neighbors in adjacency.values()) / 2
    flow_density = edge_count / max(1, n * (n - 1))
    for node, neighbors in adjacency.items():
        rows.append({'account': node, 'componentSize': component_size[node], 'degree': len(neighbors), 'kCore': core[node], 'personalizedPageRankProxy': round(pagerank[node], 10), 'flowDensity': round(flow_density, 10)})
    for row in rows: print(json.dumps(row, separators=(',', ':')))

if __name__ == '__main__': main()
