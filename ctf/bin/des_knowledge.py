"""des_knowledge.py — Des-CTF-Knowledge CLI (search / read / related / families / health).

Reads the principle-first knowledge base shipped at <plugin>/ctf/knowledge. This is the
CLI equivalent of the upstream MCP gateway so `ctf_tool` can reach the same five tools.
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "knowledge"
PRINCIPLES = ROOT / "principles"


def _tokens(value):
    import re
    text = str(value or "").lower()
    out = set(re.findall(r"[a-z][a-z0-9_+#.-]{1,}", text))
    for seg in re.findall(r"[\u4e00-\u9fff]+", text):
        out.update(seg[i:i + 2] for i in range(len(seg) - 1))
    return {t for t in out if len(t) > 1}


def search(query, family="", limit=8):
    index = json.loads((PRINCIPLES / "RETRIEVAL-INDEX.json").read_text(encoding="utf-8"))
    nodes = {}
    for line in (PRINCIPLES / "CORE-NODES.jsonl").read_text(encoding="utf-8").splitlines():
        if line.strip():
            n = json.loads(line)
            nodes[n["node_id"]] = n
    q = _tokens(query)
    if not q:
        return {"query": query, "count": 0, "results": [], "hint": "give a mechanism, condition or signal"}
    cand = set()
    for t in q:
        for nid in index.get("terms", {}).get(t, []):
            if not family or nid in index.get("families", {}).get(family, []):
                cand.add(nid)
    weights = index.get("ranking", {})
    scored = []
    for nid in cand:
        entry = index["nodes"][nid]
        hits = {}
        for field, terms in entry.get("field_terms", {}).items():
            h = sorted(q & set(terms))
            if h:
                hits[field] = h
        score = sum(len(v) * weights.get(f, 0.8) for f, v in hits.items())
        cov = len(set().union(*hits.values())) if hits else 0
        score += cov / max(len(q), 1) * 2.5
        scored.append((score, nid, sorted(hits)))
    scored.sort(key=lambda x: (-x[0], x[1]))
    results = []
    for score, nid, fields in scored[: max(1, min(int(limit), 20))]:
        node = nodes.get(nid, {})
        results.append({
            "node_id": nid,
            "title": node.get("title", ""),
            "family": node.get("family", ""),
            "score": round(score, 3),
            "summary": (node.get("retrieval_summary") or node.get("explanation") or "")[:300],
            "conditions": node.get("conditions", [])[:3],
            "observables": node.get("observables", [])[:3],
            "matched_fields": fields,
        })
    return {"query": query, "family": family or None, "count": len(results), "results": results}


def _node(nid):
    for line in (PRINCIPLES / "CORE-NODES.jsonl").read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        n = json.loads(line)
        if n.get("node_id") == nid:
            return n
    return None


def read(node_id):
    n = _node(node_id)
    if n is None:
        return {"error": "no such node: " + node_id}
    return n


def related(node_id, limit=6, relation_type=""):
    graph = json.loads((PRINCIPLES / "PRINCIPLE-GRAPH.json").read_text(encoding="utf-8"))
    edges = [e for e in graph.get("edges", []) if e.get("from") == node_id and (not relation_type or e.get("type") == relation_type)][: int(limit)]
    out = []
    for e in edges:
        to = _node(e.get("to"))
        out.append({"node_id": e.get("to"), "title": (to or {}).get("title", ""), "family": (to or {}).get("family", ""), "type": e.get("type"), "weight": e.get("weight"), "reason": e.get("reason")})
    return {"node_id": node_id, "relation_type": relation_type or None, "relations": out}


def families():
    index = json.loads((PRINCIPLES / "RETRIEVAL-INDEX.json").read_text(encoding="utf-8"))
    return {"count": len(index.get("families", {})), "families": [{"family": k, "count": len(v)} for k, v in sorted(index.get("families", {}).items(), key=lambda kv: -len(kv[1]))]}


def health():
    try:
        index = json.loads((PRINCIPLES / "RETRIEVAL-INDEX.json").read_text(encoding="utf-8"))
        count = sum(1 for line in (PRINCIPLES / "CORE-NODES.jsonl").read_text(encoding="utf-8").splitlines() if line.strip())
        graph = json.loads((PRINCIPLES / "PRINCIPLE-GRAPH.json").read_text(encoding="utf-8"))
        return {"status": "ok", "nodes": count, "families": len(index.get("families", {})), "relations": len(graph.get("edges", [])), "root": str(ROOT)}
    except Exception as exc:  # pragma: no cover
        return {"status": "error", "error": str(exc), "root": str(ROOT)}


def main(argv):
    if not argv:
        print(json.dumps({"usage": "principle search <query> [family] [limit] | read <id> | related <id> [type] [limit] | families | health"}, ensure_ascii=False))
        return 0
    cmd, rest = argv[0], argv[1:]
    try:
        if cmd == "search":
            print(json.dumps(search(rest[0] if rest else "", rest[1] if len(rest) > 1 else "", int(rest[2]) if len(rest) > 2 else 8), ensure_ascii=False))
        elif cmd == "read":
            print(json.dumps(read(rest[0] if rest else ""), ensure_ascii=False))
        elif cmd == "related":
            print(json.dumps(related(rest[0] if rest else "", int(rest[2]) if len(rest) > 2 else 6, rest[1] if len(rest) > 1 else ""), ensure_ascii=False))
        elif cmd == "families":
            print(json.dumps(families(), ensure_ascii=False))
        elif cmd == "health":
            print(json.dumps(health(), ensure_ascii=False))
        else:
            print(json.dumps({"error": "unknown command " + cmd}, ensure_ascii=False))
            return 2
    except Exception as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
