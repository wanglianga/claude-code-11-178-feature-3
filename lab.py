#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""双屏沟通板 —— 本地 / 容器服务（题 178-3 修复版）。

在附件 lab.py 的复现服务器上只做增量增强，附件语义与端点全部保留：
  * 保留附件用法：`python lab.py dist` 打印地址后常驻；静态托管与全部实验
    端点（/release /complete /publish /revoke /archive-* /submit /
    receipt-status /permission /received /receipt-deliveries）；
    /badges.svg(.35s) /clip-2.wav(.70s) 延迟与 /cards/v2-1.png 缺失语义不变。
  * 新增（发布版双屏所需）：--host/--port/--log；/healthz；
    正式发话 /board/send（按 id 幂等，跨设备双屏同步）、/board/messages、
    /board/state、/board/adopt（版次同步）。

CLI：
    python lab.py dist                  # 随机端口，打印地址后常驻
    python lab.py dist --port 8080      # 指定端口
    python lab.py dist --host 0.0.0.0 --port 8080
"""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import argparse
import json
import time
from pathlib import Path
from threading import Lock
from urllib.parse import parse_qs, urlsplit

DEFAULT_PAIR = "178"
MAX_BOARD_RECORDS = 2000


class Board:
    """配对房间：正式发话记录（按 id 幂等）与版次。"""

    def __init__(self):
        self.lock = Lock()
        self.rooms: dict[str, list[dict]] = {}
        self.versions: dict[str, int] = {}

    @staticmethod
    def pair_of(pair: str | None) -> str:
        return (pair or DEFAULT_PAIR).strip() or DEFAULT_PAIR

    def version(self, pair: str | None) -> int:
        with self.lock:
            return self.versions.get(self.pair_of(pair), 1)

    def adopt(self, pair: str | None, version: int) -> int:
        with self.lock:
            self.versions[self.pair_of(pair)] = 2 if int(version) >= 2 else 1
            return self.versions[self.pair_of(pair)]

    def send(self, pair: str | None, row: dict) -> dict:
        key = self.pair_of(pair)
        with self.lock:
            bucket = self.rooms.setdefault(key, [])
            for existing in bucket:
                if existing.get('id') == row.get('id'):
                    return existing  # 同一次确认的重试：只保留一条
            version = 2 if int(row.get('version') or 1) >= 2 else 1
            record = {
                'id': str(row.get('id') or f'gen-{len(bucket) + 1}'),
                'pair': key,
                'from': str(row.get('from') or '表达者'),
                'word': str(row.get('word') or ''),
                'index': int(row.get('index') or 0),
                'version': version,
                'layout': 'V2' if version == 2 else 'V1',
                'at': str(row.get('at') or ''),
                'booked': round(time.time() * 1000),
            }
            bucket.append(record)
            if len(bucket) > MAX_BOARD_RECORDS:
                del bucket[: len(bucket) - MAX_BOARD_RECORDS]
            record['seq'] = len(bucket)
            return record

    def list(self, pair: str | None) -> list[dict]:
        with self.lock:
            return [dict(item) for item in self.rooms.get(self.pair_of(pair), [])]


def build_handler(root: Path, board: Board, log_path: Path | None):
    """构造附件兼容的请求处理器；实验端点状态随服务器实例共享。"""
    state = {
        'release': 1,
        'missing': False,
        'received': {},
        'attempt': 0,
        'revoked': False,
        'receipt_deliveries': [],
    }
    archive_file = root / 'archive.json'
    state['archive'] = json.loads(archive_file.read_text(encoding='utf-8')) if archive_file.exists() else []
    log_lock = Lock()
    log_file = Path(log_path) if log_path else None
    if log_file:
        log_file.parent.mkdir(parents=True, exist_ok=True)

    def log_request(name: str, started: float, status: int):
        if not log_file:
            return
        entry = {
            'at': round(time.time() * 1000),
            'path': name,
            'status': status,
            'ms': round((time.perf_counter() - started) * 1000, 1),
        }
        with log_lock:
            try:
                with log_file.open('a', encoding='utf-8') as fh:
                    fh.write(json.dumps(entry, ensure_ascii=False) + '\n')
            except OSError:
                pass

    class Handler(SimpleHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def __init__(self, *args):
            super().__init__(*args, directory=str(root))

        def log_message(self, *_):
            pass

        def end_headers(self):
            self.send_header('Cache-Control', 'no-store')
            super().end_headers()

        def reply(self, value):
            data = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def read_json(self):
            length = int(self.headers.get('Content-Length') or 0)
            if not length:
                return None
            try:
                return json.loads(self.rfile.read(length))
            except (ValueError, UnicodeDecodeError):
                return None

        def _pair(self):
            return parse_qs(urlsplit(self.path).query).get('pair', [None])[0]

        def do_HEAD(self):
            if urlsplit(self.path).path == '/cards/v2-1.png' and state['missing']:
                self.send_error(404)
                return
            super().do_HEAD()

        def do_GET(self):
            url = urlsplit(self.path)
            name = url.path
            pair = self._pair()
            started = time.perf_counter()
            status = 200
            try:
                if name == '/healthz':
                    self.reply({'ok': True})
                elif name == '/board/state':
                    self.reply({'pair': Board.pair_of(pair), 'version': board.version(pair)})
                elif name == '/board/messages':
                    self.reply({'pair': Board.pair_of(pair), 'messages': board.list(pair)})
                elif name == '/release':
                    self.reply(state['release'])
                elif name == '/received':
                    self.reply(list(state['received'].values()))
                elif name == '/receipt-deliveries':
                    self.reply(state['receipt_deliveries'])
                elif name == '/archive-status':
                    self.reply({'records': len(state['archive'])})
                elif name == '/archive-search':
                    query = parse_qs(url.query).get('q', [''])[0]
                    if query == '喝水':
                        time.sleep(.24)
                    rows = [row for row in state['archive']
                            if query in row['current'] or any(query in term for term in row['revisions'])]
                    self.reply(rows)
                elif name == '/permission':
                    self.reply(not state['revoked'])
                elif name == '/cards/v2-1.png' and state['missing']:
                    status = 404
                    self.send_error(404)
                else:
                    if name == '/badges.svg':
                        time.sleep(.35)
                    if name == '/clip-2.wav':
                        time.sleep(.70)
                    super().do_GET()
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass
            finally:
                log_request(name, started, status)

        def do_POST(self):
            url = urlsplit(self.path)
            name = url.path
            pair = self._pair()
            started = time.perf_counter()
            try:
                if name == '/board/send':
                    row = self.read_json()
                    if not isinstance(row, dict):
                        self.send_error(400)
                        return
                    self.reply(board.send(pair, row))
                elif name == '/board/adopt':
                    payload = self.read_json() or {}
                    self.reply({'version': board.adopt(pair, int(payload.get('version') or 2))})
                elif name == '/publish':
                    state['release'], state['missing'] = 2, True
                    self.reply(state['release'])
                elif name == '/complete':
                    state['missing'] = False
                    self.reply(state['release'])
                elif name == '/revoke':
                    state['revoked'] = True
                    self.reply(True)
                elif name == '/archive-correction':
                    row = next(item for item in state['archive'] if item['id'] == 'EV-3042')
                    if row['version'] == 2:
                        row['revisions'].append(row['current'])
                        row.update(current='常温水', version=3)
                    self.reply(row)
                elif name == '/receipt-status':
                    ids = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                    self.reply([receipt_id for receipt_id in ids if receipt_id in state['received']])
                elif name == '/submit':
                    rows = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                    state['attempt'] += 1
                    state['receipt_deliveries'].append([row['id'] for row in rows])
                    for row in rows[:3] if state['attempt'] == 1 else rows:
                        state['received'].setdefault(row['id'], dict(row, booked=round(time.time() * 1000)))
                    self.reply([row['id'] for row in (rows[:2] if state['attempt'] == 1 else rows)])
                else:
                    self.send_error(404)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass
            finally:
                log_request(name, started, 200)

        def send_error(self, code, message=None, explain=None):
            super().send_error(code, message, explain)

    return Handler


def serve(root: Path, host: str = '127.0.0.1', port: int = 0, log_path: str | None = None):
    board = Board()
    handler = build_handler(root, board, Path(log_path) if log_path else None)
    with ThreadingHTTPServer((host, port), handler) as server:
        print(f'http://{host}:{server.server_port}', flush=True)
        try:
            server.serve_forever()
        finally:
            server.server_close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='双屏沟通板服务器')
    parser.add_argument('root', nargs='?', default='dist')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=0)
    parser.add_argument('--log', default=None)
    args = parser.parse_args()
    serve(Path(args.root).resolve(), args.host, args.port, args.log)
