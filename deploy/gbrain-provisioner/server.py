"""Two authenticated HTTP routes. TLS terminates at the operator's proxy."""

import asyncio
from http import HTTPStatus
import json
import os
import re
import sys

from owner import Conflict, Diagnostic, Owner, OwnerFailure, UUID, unique_object
from provisioner import Config, PERSONAL, Provisioner


ERRORS = {
    400: "invalid_request", 401: "unauthorized", 403: "forbidden",
    404: "not_found", 408: "timeout", 409: "ownership_conflict",
    429: "busy", 503: "unavailable",
}
TIMEOUT = 18
ROUTE = re.compile(rf"/v1/workspaces/({UUID})/(?:capabilities|projects/({UUID})/source)")


class RequestError(Exception):
    pass


def check(ok, code=400):
    if not ok:
        raise RequestError(code)


async def request(reader, service):
    # One bounded HTTP/1.x request per connection. No URL rewriting, folded
    # headers, ambiguous framing, chunked uploads or transfer negotiation.
    try:
        raw = await reader.readuntil(b"\r\n\r\n")
        lines = raw[:-4].decode("ascii").split("\r\n")
        method, path, protocol = lines[0].split(" ")
    except (asyncio.LimitOverrunError, asyncio.IncompleteReadError, ValueError):
        raise RequestError(400) from None
    check(protocol in ("HTTP/1.0", "HTTP/1.1") and len(lines) <= 64)
    headers = {}
    for line in lines[1:]:
        key, _, value = line.partition(":")
        key = key.lower()
        check(re.fullmatch(r"[a-z0-9_-]+", key) and ":" in line and key not in headers
              and re.fullmatch(r"[\t -~]*", value))
        headers[key] = value.strip(" \t")
    authorized = service.authenticate(headers.get("authorization", ""))
    check(authorized, 401)
    prefix = service.config.prefix
    match = ROUTE.fullmatch(path.removeprefix(prefix)) if path.startswith(prefix) else None
    check(match, 404)
    workspace, project = match.groups()
    check(workspace == authorized, 403)
    check(headers.get("host") and headers.get("accept", "").lower() == "application/json")
    check(not {"transfer-encoding", "content-encoding", "cookie", "expect"} & headers.keys())
    length = headers.get("content-length", "0")
    check(re.fullmatch(r"0|[1-9][0-9]{0,4}", length))
    endpoint = service.config.endpoint
    if project is None:
        check(method == "GET", 404)
        check(length == "0")
        return 200, {"version": 1, "workspace_id": workspace, "mcp_endpoint": endpoint,
                     "capabilities": ["project_sources"]}

    check(method == "PUT", 404)
    check(project != PERSONAL)
    check(headers.get("idempotency-key") == f"chatlas-{workspace}-{project}")
    check(re.fullmatch(r"application/json(?:\s*;\s*charset=utf-8)?",
                       headers.get("content-type", "").lower()))
    check(0 < int(length) <= 8192)
    try:
        body = await reader.readexactly(int(length))
        data = json.loads(body.decode("utf-8"), object_pairs_hook=unique_object)
    except (asyncio.IncompleteReadError, ValueError, RecursionError):
        raise RequestError(400) from None
    check(isinstance(data, dict) and set(data) == {"version", "mcp_endpoint", "access", "federated"}
          and type(data["version"]) is int and data["version"] == 1
          and data["federated"] is False and data["access"] == "single_source_read_write"
          and isinstance(data["mcp_endpoint"], str))
    check(data["mcp_endpoint"] == endpoint, 409)
    return await service.ensure(workspace, project)


class Handler:
    def __init__(self, service):
        self.service = service
        self.active = 0

    async def handle(self, reader, writer):
        self.active += 1
        diagnostic = ""
        try:
            try:
                check(self.active <= 32, 429)
                async with asyncio.timeout(TIMEOUT):
                    status, result = await request(reader, self.service)
                body = json.dumps(result, separators=(",", ":")).encode("utf-8")
                check(len(body) <= 32768, 503)
            except RequestError as problem:
                status = problem.args[0]
            except Conflict:
                status = 409
            except TimeoutError:
                status = 408
            except OwnerFailure as problem:
                status = 503
                if isinstance(problem.diagnostic, Diagnostic):
                    diagnostic = f"X-Chatlas-Provision-Issue: {problem.diagnostic.value}\r\n"
            except Exception:
                # No exception text, access logs, request data or CLI output.
                status = 503
            if status in ERRORS:
                body = json.dumps({"error": {"code": ERRORS[status]}}).encode("utf-8")
            headers = (
                f"HTTP/1.1 {status} {HTTPStatus(status).phrase}\r\n"
                "Content-Type: application/json; charset=utf-8\r\n"
                "Cache-Control: no-store\r\nConnection: close\r\n"
                f"{diagnostic}"
                f"Content-Length: {len(body)}\r\n\r\n"
            )
            writer.write(headers.encode("ascii") + body)
            await asyncio.wait_for(writer.drain(), 1)
        except (ConnectionError, TimeoutError):
            pass
        finally:
            self.active -= 1
            writer.close()


async def main():
    initialize = sys.argv[1:] == ["init"]
    if not initialize and sys.argv[1:] != ["serve"]:
        raise SystemExit("Expected init or serve.")
    os.umask(0o077)
    cfg = Config.load()
    service = Provisioner(cfg, Owner(cfg.executable, cfg.home, cfg.endpoint))
    async with asyncio.timeout(60):
        await service.open(initialize=initialize)
    if initialize:
        print("Deployment verified. Workspace tokens are in private storage.")
        return
    server = await asyncio.start_server(Handler(service).handle,
                                        os.getenv("CHATLAS_BIND", "127.0.0.1"), 3132,
                                        limit=16384)
    async with server:
        print("Chatlas provisioner ready.", flush=True)
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
    except Exception:
        sys.exit("Startup failed. Check configuration, owner identity, permissions and private state.")
