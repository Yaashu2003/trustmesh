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
    seen, rows = set(), []
    for node in adjacency:
        if node in seen: continue
        stack, component = [node], []
        while stack:
            cur = stack.pop()
            if cur in seen: continue
            seen.add(cur); component.append(cur); stack.extend(adjacency[cur] - seen)
        for cur in component: rows.append({'account': cur, 'componentSize': len(component), 'degree': len(adjacency[cur])})
    for row in rows: print(json.dumps(row, separators=(',', ':')))

if __name__ == '__main__': main()
