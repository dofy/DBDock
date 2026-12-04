"""Serve the read-only AI scenario dataset on DBDock's test-only D1 /raw endpoint."""

import json
import re
import sqlite3
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


class RawQueries(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/accounts/dbdock-local-fixture/d1/database/scenarios/raw":
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        try:
            sql = body["sql"]
            if re.search(r"\b(?:FROM|JOIN)\s+pragma_\w+\s*\(|\bsqlite_version\s*\(", sql, re.I):
                raise sqlite3.OperationalError("unsupported D1 catalog function")
            cursor = self.server.database.execute(sql, body.get("params", []))
            rows = {"columns": [c[0] for c in cursor.description], "rows": cursor.fetchall()}
            envelope = {"success": True, "result": [{"results": rows}]}
        except sqlite3.Error as error:
            envelope = {"success": False, "errors": [{"message": str(error)}]}
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(envelope).encode())

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    fixture = Path(__file__).resolve().parents[2] / "src-tauri/src/ai/grounded/scenarios.sql"
    with HTTPServer(("127.0.0.1", 0), RawQueries) as server:
        server.database = sqlite3.connect(":memory:")
        server.database.executescript(fixture.read_text())
        server.database.execute("PRAGMA query_only = ON")
        print(server.server_port, flush=True)
        server.serve_forever()
