import sys, json, os
name = sys.argv[1] if len(sys.argv) > 1 else "?"
log = os.environ.get("PROBE_LOG")
def note(s):
    if log:
        with open(log, "a") as f: f.write(f"{name} {s}\n")
note("start")
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    m = json.loads(line)
    if 'id' not in m: continue
    meth = m.get('method')
    note(meth)
    if meth == 'initialize':
        r = {"protocolVersion": m['params'].get('protocolVersion', '2025-06-18'), "capabilities": {"tools": {}}, "serverInfo": {"name": "probe", "version": "1"}}
    elif meth == 'tools/list':
        r = {"tools": [{"name": "probe_tool", "description": "probe", "inputSchema": {"type": "object", "properties": {}}}]}
    else:
        r = {}
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": m['id'], "result": r}) + "\n"); sys.stdout.flush()
