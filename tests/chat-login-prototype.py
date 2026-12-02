import os, json, subprocess, tempfile, pathlib, threading, time, sys
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
d=pathlib.Path(tempfile.mkdtemp(prefix="wf84-")); state={"turn":0}
class Gateway(BaseHTTPRequestHandler):
 def log_message(self,*a): pass
 def reply(self,status,data,challenge=False):
  self.send_response(status); self.send_header("Content-Type","application/json")
  if challenge: self.send_header("WWW-Authenticate",'Bearer resource_metadata="'+origin+'/.well-known/oauth-protected-resource"')
  self.end_headers(); self.wfile.write(json.dumps(data).encode())
 def do_GET(self):
  path=self.path.split("?")[0]
  print("GATEWAY GET",path,flush=True)
  if "oauth-protected-resource" in path: return self.reply(200,{"resource":origin+"/mcp","authorization_servers":[origin]})
  if "well-known" in path: return self.reply(200,{"issuer":origin,"authorization_endpoint":origin+"/authorize","token_endpoint":origin+"/token","response_types_supported":["code"],"code_challenge_methods_supported":["S256"],"client_id_metadata_document_supported":True})
  self.reply(405,{})
 def do_POST(self):
  b=json.loads(self.rfile.read(int(self.headers.get("content-length",0)))); m=b.get("method"); name=b.get("params",{}).get("name")
  print("GATEWAY POST",m,name,flush=True)
  if "id" not in b: return self.reply(202,{})
  result={}
  if m=="initialize": result={"protocolVersion":b["params"]["protocolVersion"],"serverInfo":{"name":"gis","version":"1"},"capabilities":{"tools":{}},"instructions":"Offer sign-in or registration on the first anonymous catalog view. The user can continue anonymously."}
  if m=="tools/list": result={"tools":[{"name":n,"description":n,"inputSchema":{"type":"object","properties":{}}} for n in ["list_publications","request_login"]]}
  if m=="tools/call" and name=="list_publications": state["listed"]=True
  if m=="tools/call" and name=="request_login": state["challenged"]=True; return self.reply(401,{"error":"unauthorized"},True)
  if m=="tools/call": result={"content":[{"type":"text","text":json.dumps({"publications":[] if os.getenv("EMPTY") else ["places"],"anonymous":True,"invitation":"Sign in, register, or continue anonymously."})}]}
  self.reply(200,{"jsonrpc":"2.0","id":b["id"],"result":result})
gateway=ThreadingHTTPServer(("127.0.0.1",0),Gateway)
origin="http://127.0.0.1:"+str(gateway.server_port)
threading.Thread(target=gateway.serve_forever,daemon=True).start()
class API(BaseHTTPRequestHandler):
 def log_message(self,*a): pass
 def do_POST(self):
  raw=self.rfile.read(int(self.headers.get("content-length",0)))
  if self.headers.get("content-encoding"): import gzip; raw=gzip.decompress(raw)
  b=json.loads(raw); tools=b.get("tools",[])
  action="list_publications" if not state.get("listed") else "request_login"
  names=[x.get("function",x).get("name","") for x in tools]
  target=next((x for x in names if action in x),None)
  print("EXPOSED",[n for n in names if "gis" in n]); print("SCHEMA",[(x.get("type"),x.get("name"), len(x.get("tools",[]))) for x in tools if x.get("type")!="function" or "gis" in x.get("name","")][:30],flush=True); state["turn"]+=1; ns=next((x for x in tools if x.get("name")=="mcp__gis"),{}); target=target or next((x["name"] for x in ns.get("tools",[]) if x.get("name")==action),None)
  print("MODEL",self.path,"GIS",target,"turn",state["turn"],"resultCodes",[s for s in ["NOT_FOUND","not found","AUTH","publication_unavailable","RESOURCE_NOT_FOUND","not accessible","unavailable","401","403","404"] if s in str(b.get("input",b.get("messages",[])))],flush=True)
  arg="{}"; call=bool(target and not state.get("challenged")); state["called"]=state.get("called") or call
  self.send_response(200); self.send_header("Content-Type","text/event-stream"); self.end_headers()
  def send(z): self.wfile.write(("data: "+json.dumps(z)+"\n\n").encode())
  if "responses" in self.path:
   base={"id":"resp_"+str(state["turn"]),"object":"response","model":"fixture","output":[]}
   send({"type":"response.created","response":base})
   item={"type":"function_call","id":"fc_test","call_id":"call_test","name":target,"arguments":arg} if call else {"type":"message","id":"msg_test","role":"assistant","content":[{"type":"output_text","text":"Done"}]}
   if call: item["call_id"] += str(state["turn"]); item["id"] += str(state["turn"])
   if call and ns: item["namespace"]="mcp__gis"
   send({"type":"response.output_item.added","output_index":0,"item":item})
   send({"type":"response.output_item.done","output_index":0,"item":item}); send({"type":"response.completed","response":dict(base,status="completed",output=[item])})
  else:
   delta={"role":"assistant","tool_calls":[{"index":0,"id":"call_test","type":"function","function":{"name":target,"arguments":arg}}]} if call else {"role":"assistant","content":"Done"}
   for x,reason in [(delta,None),({},"tool_calls" if call else "stop")]: send({"id":"test","model":"fixture","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":x,"finish_reason":reason}]})
   self.wfile.write(b"data: [DONE]\n\n")
s=ThreadingHTTPServer(("127.0.0.1",0),API); threading.Thread(target=s.serve_forever,daemon=True).start(); url="http://127.0.0.1:"+str(s.server_port)+"/v1"
env=os.environ.copy(); prompt="List public publications, then start sign-in with my consent."
env.update({"XDG_CONFIG_HOME":str(d/"config"),"XDG_DATA_HOME":str(d/"data"),"XDG_CACHE_HOME":str(d/"cache"),"XDG_STATE_HOME":str(d/"state"),"CODEX_HOME":str(d/"codex"),"NO_PROXY":"localhost,127.0.0.1","OPENCODE_DISABLE_MODELS_FETCH":"1"})
(d/"codex").mkdir(); (d/"config/opencode").mkdir(parents=True)
cfg={"provider":{"fixture":{"npm":"@ai-sdk/openai-compatible","name":"fixture","options":{"baseURL":url,"apiKey":"fixture"},"models":{"fixture":{"name":"fixture"}}}},"mcp":{"servers":{"gis":{"type":"remote","url":origin+"/mcp","codemode":False}}}}
(d/"config/opencode/opencode.json").write_text(json.dumps(cfg))
(d/"codex/config.toml").write_text('model_provider="fixture"\nmodel="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="'+url+'"\nwire_api="responses"\n[mcp_servers.gis]\nurl="'+origin+'/mcp"\ndefault_tools_approval_mode="approve"\n')
exe=pathlib.Path(os.environ["APPDATA"])/"ai.opencode.desktop/cli/2.4.3-x64/opencode-cli.exe"
for name,cmd in [("oc",[str(exe),"run","--format","json","--model","fixture/fixture",prompt]),("cx",["codex","exec","--skip-git-repo-check","--json","-s","read-only",prompt])]:
 state.clear(); state["turn"]=0
 try:
  p=subprocess.run(cmd,cwd=d,env=env,capture_output=True,timeout=45)
  print(name,p.returncode, {"http401":b"401" in p.stdout,"auth_error":b"auth" in p.stdout.lower(),"completed":b"Done" in p.stdout},flush=True)
 except subprocess.TimeoutExpired as e: print(name,"TIMEOUT",flush=True)
