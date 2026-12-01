"""Run the hardware-free demo or review an exported capture on localhost."""
import argparse
from pathlib import Path
import sys
import threading
import webbrowser

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from serve import Handler, Server

class DemoHandler(Handler):
    capture = None

    def do_GET(self):
        if self.path == "/__smart-cube-capture.json" and self.capture is not None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(self.capture)))
            self.end_headers()
            self.wfile.write(self.capture)
            return
        super().do_GET()

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--port", type=int, default=5387)
    parser.add_argument("--capture", type=Path, help="Open this smart-cube JSON export directly")
    args = parser.parse_args()
    entry = "smart-cube-demo.html"
    if args.capture:
        try:
            with args.capture.open("rb") as handle:
                DemoHandler.capture = handle.read(1_800_001)
        except OSError as error:
            parser.error(str(error))
        if len(DemoHandler.capture) > 1_800_000:
            parser.error("This capture is too large")
        entry = "smart-cube-replay.html?capture=1"
    url = f"http://127.0.0.1:{args.port}/{entry}"
    try:
        server = Server(("127.0.0.1", args.port), DemoHandler)
    except OSError:
        print(f"Port {args.port} is already in use. If the demo is running, open {url}", flush=True)
        sys.exit(1)
    print(f"Smart cube local demo: {url}", flush=True)
    if not args.no_browser:
        threading.Timer(.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
