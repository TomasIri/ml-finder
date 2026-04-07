#!/usr/bin/env python3
"""
ML Finder — Servidor local
Sirve la app y hace de proxy para Mercado Libre (evita el bloqueo CORS del browser).
"""
import http.server
import urllib.request
import urllib.parse
import os
import webbrowser
import threading
import time
import sys

PORT = int(os.environ.get('PORT', 8765))
DIR  = os.path.dirname(os.path.abspath(__file__))

ALLOWED_HOSTS = ('listado.mercadolibre.com.ar',)


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIR, **kwargs)

    def do_GET(self):
        if self.path.startswith('/ml-proxy?'):
            self._handle_proxy()
        else:
            super().do_GET()

    def _handle_proxy(self):
        qs  = urllib.parse.urlparse(self.path).query
        params = urllib.parse.parse_qs(qs)
        url = params.get('url', [''])[0]

        # Solo permitir URLs de ML (seguridad básica)
        parsed = urllib.parse.urlparse(url)
        if not (parsed.hostname and parsed.hostname.endswith('.mercadolibre.com.ar')):
            self._error(403, 'Host no permitido')
            return

        try:
            req_headers = {
                'User-Agent': self.headers.get('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'),
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
                'Accept-Language': self.headers.get('Accept-Language', 'es-AR,es;q=0.9,en-US;q=0.8,en;q=0.7'),
                'Sec-Fetch-Dest': 'document',
                'Sec-Fetch-Mode': 'navigate',
                'Sec-Fetch-Site': 'none',
                'Sec-Fetch-User': '?1',
                'Upgrade-Insecure-Requests': '1'
            }
            req = urllib.request.Request(url, headers=req_headers)
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = resp.read()

            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(data)

        except urllib.request.HTTPError as e:
            self._error(e.code, f'Error de ML: {e.reason}')
        except Exception as e:
            self._error(502, str(e))

    def _error(self, code, msg):
        body = msg.encode()
        self.send_response(code)
        self.send_header('Content-Type', 'text/plain')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        # Mostrar solo errores, silenciar peticiones normales
        if args and str(args[1]) not in ('200', '304'):
            super().log_message(fmt, *args)


def open_browser():
    # Only open browser if running locally
    if os.environ.get('PORT') is None:
        time.sleep(1.2)
        webbrowser.open(f'http://localhost:{PORT}/ml-finder.html')


if __name__ == '__main__':
    try:
        server = http.server.HTTPServer(('0.0.0.0', PORT), Handler)
    except OSError:
        print(f'Puerto {PORT} ocupado. Cerrá otras instancias y volvé a intentar.')
        sys.exit(1)

    t = threading.Thread(target=open_browser, daemon=True)
    t.start()

    print(f'\n  ML Finder corriendo en: http://localhost:{PORT}/ml-finder.html')
    print('  Presioná Ctrl+C para detener el servidor.\n')

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nServidor detenido.')
