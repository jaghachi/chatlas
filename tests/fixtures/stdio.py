"""Small stdlib-only MCP peer for the Linux stdio integration test."""
import json
import os
import sys

if any(os.getenv(key) for key in ("HOME", "USERPROFILE", "OPENAI_API_KEY", "CHATLAS_CLIENT_KEY")):
    sys.exit(1)
if os.getenv("SHELF") != "orchard" or any(key.startswith("CHATLAS_TOOL_") for key in os.environ):
    sys.exit(1)

for line in sys.stdin:
    message = json.loads(line)
    if "id" not in message:
        continue
    method = message["method"]
    if method == "initialize":
        result = {"protocolVersion": message["params"]["protocolVersion"],
                  "capabilities": {"tools": {}}, "serverInfo": {"name": "orchard", "version": "1"}}
    elif method == "tools/list":
        schema = {"type": "object", "required": ["shelf", "text"], "additionalProperties": False,
                  "properties": {"shelf": {"type": "string"}, "text": {"type": "string", "maxLength": 200}}}
        result = {"tools": [{"name": "lookup", "inputSchema": schema}]}
    elif method == "tools/call":
        args = message["params"]["arguments"]
        if message["params"]["name"] != "lookup" or args["shelf"] != os.environ["SHELF"]:
            sys.exit(2)
        with open("python.pid", "x", encoding="ascii") as marker:
            marker.write(str(os.getpid()))
        result = {"content": [{"type": "text", "text": "Reviewed " + args["text"]}]}
    else:
        sys.exit(3)
    print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}), flush=True)
