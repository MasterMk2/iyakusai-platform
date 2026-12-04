#!/usr/bin/env python3
"""The 証憑 intake's client (2026-12-04): signed calls to the app's internal routes /internal/books/filebox/*.

Runs where the app is reachable without the reverse proxy (the production server itself, or the Bot's container),
with one key of books-filebox-ingest.json. Standard library only (the server has python3 and nothing else).

  python3 filebox-ingest.py --base http://<app>:5178 --key-id bot --key-file <key file> list --state open
  python3 filebox-ingest.py ... put <file> --ref drive:sha256:<hex> [--thumb <small jpeg>] [--fields '<json>']
  python3 filebox-ingest.py ... candidates <fb_id> [--q <words>]
  python3 filebox-ingest.py ... attach <fb_id> --version <n> (--journal <jn_id> | --tx <tx_id>)
  python3 filebox-ingest.py ... batch <manifest.jsonl>      # one JSON a line: {"file", "ref", "thumb"?, "fields"?, "attach"?}

The signature is svc-auth/v1 (app/src/server/tasks/signing.ts): HMAC-SHA256 over the version, the client
`filebox-ingest:<key id>`, the method, the exact path, the time (ms), a nonce, an empty actor and the SHA-256 of the
body. The key never leaves the file it is read from and is never printed.
"""
import argparse
import base64
import hashlib
import hmac
import json
import secrets
import sys
import time
import urllib.error
import urllib.request

PATHS = {name: f'/internal/books/filebox/{name}' for name in ('items', 'list', 'update', 'candidates', 'attach')}


def read_key(path):
    text = open(path, encoding='utf-8').read().strip()
    try:
        if len(text) % 2 == 0 and all(c in '0123456789abcdefABCDEF' for c in text):
            key = bytes.fromhex(text)
        else:
            key = base64.b64decode(text + '=' * (-len(text) % 4), altchars=b'-_' if ('-' in text or '_' in text) else None)
    except ValueError:
        sys.exit('鍵のファイルを読めません（16 進か base64 の 32 バイト以上）。')
    if len(key) < 32:
        sys.exit('鍵は 32 バイト以上にしてください。')
    return key


def signed_headers(key, client, path, body, now_ms=None, nonce=None):
    timestamp = str(now_ms if now_ms is not None else int(time.time() * 1000))
    nonce = nonce or secrets.token_urlsafe(18)
    canonical = '\n'.join(['svc-auth/v1', client, 'POST', path, timestamp, nonce, '', hashlib.sha256(body).hexdigest()])
    signature = hmac.new(key, canonical.encode('utf-8'), hashlib.sha256).hexdigest()
    return {'x-svc-client': client, 'x-svc-timestamp': timestamp, 'x-svc-nonce': nonce, 'x-svc-signature': signature}


class Intake:
    def __init__(self, base, key_id, key):
        self.base = base.rstrip('/')
        self.client = f'filebox-ingest:{key_id}'
        self.key = key

    def call(self, name, payload):
        path = PATHS[name]
        body = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        headers = {'content-type': 'application/json', **signed_headers(self.key, self.client, path, body)}
        request = urllib.request.Request(self.base + path, data=body, headers=headers, method='POST')
        try:
            with urllib.request.urlopen(request, timeout=120) as res:
                return res.status, json.loads(res.read().decode('utf-8'))
        except urllib.error.HTTPError as err:
            try:
                return err.code, json.loads(err.read().decode('utf-8'))
            except ValueError:
                return err.code, {'ok': False, 'message': err.reason}

    def put(self, file, ref, thumb=None, fields=None, name=None):
        data = open(file, 'rb').read()
        payload = {'ref': ref, 'name': name or file.replace('\\', '/').rsplit('/', 1)[-1], 'data': base64.b64encode(data).decode('ascii')}
        if thumb:
            payload['thumb'] = base64.b64encode(open(thumb, 'rb').read()).decode('ascii')
        if fields is not None:
            payload['fields'] = fields
        return self.call('items', payload)


def main(argv=None):
    # JSON in UTF-8 whatever the console (Windows' pipes default to the locale's code page).
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    p = argparse.ArgumentParser(description='証憑の取り込み（鍵で呼ぶ内部の経路）')
    p.add_argument('--base', required=True, help='アプリの内部の宛先（Caddy を通らない道。例 http://<アプリのコンテナ>:5178）')
    p.add_argument('--key-id', required=True)
    p.add_argument('--key-file', required=True)
    sub = p.add_subparsers(dest='command', required=True)
    s = sub.add_parser('list')
    s.add_argument('--state', default='all', choices=['all', 'open', 'attached', 'ignored'])
    s.add_argument('--page', type=int, default=1)
    s.add_argument('--ref')
    s = sub.add_parser('put')
    s.add_argument('file')
    s.add_argument('--ref', required=True)
    s.add_argument('--thumb')
    s.add_argument('--fields', help='JSON: kind・docDate・amountYen・partner・memo')
    s.add_argument('--name')
    s = sub.add_parser('candidates')
    s.add_argument('id')
    s.add_argument('--q')
    s = sub.add_parser('attach')
    s.add_argument('id')
    s.add_argument('--version', type=int, required=True)
    g = s.add_mutually_exclusive_group(required=True)
    g.add_argument('--journal')
    g.add_argument('--tx')
    s = sub.add_parser('batch')
    s.add_argument('manifest')
    a = p.parse_args(argv)
    intake = Intake(a.base, a.key_id, read_key(a.key_file))

    if a.command == 'list':
        status, out = intake.call('list', {'state': a.state, 'page': a.page, **({'ref': a.ref} if a.ref else {})})
    elif a.command == 'put':
        status, out = intake.put(a.file, a.ref, a.thumb, json.loads(a.fields) if a.fields else None, a.name)
    elif a.command == 'candidates':
        status, out = intake.call('candidates', {'id': a.id, **({'q': a.q} if a.q else {})})
    elif a.command == 'attach':
        target = {'kind': 'journal', 'id': a.journal} if a.journal else {'kind': 'tx', 'id': a.tx}
        status, out = intake.call('attach', {'id': a.id, 'expectedVersion': a.version, 'target': target})
    else:
        # One line a file: put it in (a duplicate is found by its ref), then attach it when the line says where.
        failed = 0
        for n, line in enumerate(open(a.manifest, encoding='utf-8'), 1):
            if not line.strip():
                continue
            row = json.loads(line)
            status, out = intake.put(row['file'], row['ref'], row.get('thumb'), row.get('fields'), row.get('name'))
            result = {'line': n, 'ref': row['ref'], 'http': status, 'put': out.get('status'), 'id': (out.get('item') or {}).get('id'), 'message': out.get('message')}
            item = out.get('item') or {}
            if status == 200 and row.get('attach') and item.get('state') == 'open':
                st, att = intake.call('attach', {'id': item['id'], 'expectedVersion': item['version'], 'target': row['attach']})
                result.update({'attachHttp': st, 'attached': ((att.get('item') or {}).get('attached') or {}).get('number'), 'attachMessage': att.get('message')})
                status = st if st != 200 else status
            if status != 200:
                failed += 1
            print(json.dumps(result, ensure_ascii=False), flush=True)
        return 1 if failed else 0
    # The HTTP status as `http`; the answer's own fields (status: stored/duplicate, item…) as they came.
    print(json.dumps({'http': status, **out}, ensure_ascii=False, indent=1))
    return 0 if status == 200 else 1


if __name__ == '__main__':
    sys.exit(main())
