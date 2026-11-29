import json, sys, time, re, os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
LOG = open(os.environ.get('MOCK_LOG', os.devnull), 'a')
COUNT = [0]
def sse(h, ev, data):
    h.wfile.write(f"event: {ev}\ndata: {json.dumps(data)}\n\n".encode()); h.wfile.flush()
class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def do_GET(self):
        body = json.dumps({"object":"list","data":[{"id":"mock-model","object":"model"}]}).encode()
        self.send_response(200); self.send_header('content-type','application/json'); self.send_header('content-length',str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        n = int(self.headers.get('content-length', 0)); raw = self.rfile.read(n)
        try: req = json.loads(raw)
        except Exception: req = {"_raw": raw[:200].decode('latin1')}
        COUNT[0] += 1
        LOG.write(json.dumps({"path": self.path, "req": req})+"\n"); LOG.flush()
        inp = req.get('input', []) if isinstance(req, dict) else []
        last = inp[-1] if inp else {}
        utext = ''
        for it in inp:
            if it.get('type') == 'message' and it.get('role') == 'user':
                for c in it.get('content', []):
                    if c.get('type') == 'input_text': utext = c.get('text','')
        if 'FAILNOW' in utext and os.path.exists(os.environ.get('FAIL_FLAG', '/nonexistent')):
            body=b'{"error":{"message":"bad"}}'
            self.send_response(400); self.send_header('content-type','application/json'); self.send_header('content-length',str(len(body))); self.end_headers(); self.wfile.write(body); return
        tools = [t.get('name') for t in req.get('tools', [])] if isinstance(req, dict) else []
        self.send_response(200); self.send_header('content-type','text/event-stream'); self.send_header('cache-control','no-cache'); self.end_headers()
        rid = f"resp_{COUNT[0]}"
        sse(self, 'response.created', {"type":"response.created","response":{"id":rid}})
        items = []
        if last.get('type') in ('function_call_output','custom_tool_call_output'):
            items.append(('text', "Done. Output was: " + str(last.get('output'))[:300]))
        else:
            if 'PREAMBLE' in utext:
                items.append(('text', 'First I will look around.'))
            m = re.search(r'RUN:(.+)', utext)
            p2 = re.search(r'PATCH2:(\S+)', utext)
            p = re.search(r'PATCH:(\S+)', utext)
            u = re.search(r'PATCHUPD:(\S+)', utext)
            d = re.search(r'PATCHDEL:(\S+)', utext)
            if p2:
                items.append(('custom', 'apply_patch', f"*** Begin Patch\n*** Update File: {p2.group(1)}\n@@\n-line2\n+LINE2 changed\n*** End Patch\n"))
                items.append(('custom', 'apply_patch', f"*** Begin Patch\n*** Update File: {p2.group(1)}\n@@\n-line3\n+LINE3 changed\n*** End Patch\n"))
            elif m:
                cmd = m.group(1).strip()
                if cmd.startswith('ESC '): args={"cmd": cmd[4:], "sandbox_permissions": "require_escalated", "justification": "need it"}
                elif cmd.startswith('ESCNJ '): args={"cmd": cmd[6:], "sandbox_permissions": "require_escalated"}
                else: args={"cmd": cmd}
                items.append(('call', 'exec_command', json.dumps(args)))
            elif u:
                items.append(('custom', 'apply_patch', f"*** Begin Patch\n*** Update File: {u.group(1)}\n@@\n-line2\n+LINE2 changed\n*** End Patch\n"))
            elif d:
                items.append(('custom', 'apply_patch', f"*** Begin Patch\n*** Delete File: {d.group(1)}\n*** End Patch\n"))
            elif p:
                items.append(('custom', 'apply_patch', f"*** Begin Patch\n*** Add File: {p.group(1)}\n+hello from patch\n*** End Patch\n") if 'apply_patch' in tools else ('text','no apply_patch'))
            elif 'SLOW' in utext:
                sse(self, 'response.output_item.added', {"type":"response.output_item.added","output_index":0,"item":{"type":"message","role":"assistant","id":"msg_1","content":[]}})
                for i in range(30):
                    sse(self, 'response.output_text.delta', {"type":"response.output_text.delta","delta":f"chunk{i} ","item_id":"msg_1","output_index":0,"content_index":0}); time.sleep(0.3)
                items.append(('text', 'slow done'))
            else:
                items.append(('text', "Hello from mock. tools=" + ','.join(map(str,tools))))
        for i, it in enumerate(items):
            if it[0] == 'text':
                txt = it[1]
                sse(self, 'response.output_item.added', {"type":"response.output_item.added","output_index":i,"item":{"type":"message","role":"assistant","id":f"msg_{i}","content":[]}})
                for k in range(0, len(txt), 20):
                    sse(self, 'response.output_text.delta', {"type":"response.output_text.delta","delta":txt[k:k+20],"item_id":f"msg_{i}","output_index":i,"content_index":0})
                sse(self, 'response.output_item.done', {"type":"response.output_item.done","output_index":i,"item":{"type":"message","role":"assistant","id":f"msg_{i}","content":[{"type":"output_text","text":txt}]}})
            elif it[0] == 'call':
                sse(self, 'response.output_item.done', {"type":"response.output_item.done","output_index":i,"item":{"type":"function_call","id":f"fc_{i}","call_id":f"call_{COUNT[0]}_{i}","name":it[1],"arguments":it[2]}})
            elif it[0] == 'custom':
                sse(self, 'response.output_item.done', {"type":"response.output_item.done","output_index":i,"item":{"type":"custom_tool_call","id":f"ct_{i}","call_id":f"call_{COUNT[0]}_{i}","name":it[1],"input":it[2]}})
        sse(self, 'response.completed', {"type":"response.completed","response":{"id":rid,"usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":0},"output_tokens":20,"output_tokens_details":{"reasoning_tokens":0},"total_tokens":120}}})
        self.close_connection = True
ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
