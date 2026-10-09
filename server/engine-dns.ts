// Runs in the session runtime's network namespace, where the parent Docker
// resolver (including 127.0.0.11) is reachable. Nested containers use this
// forwarder's non-loopback address instead of Docker's public-DNS fallback.
export const engineDnsServer = String.raw`
import ipaddress, os, socket, socketserver, struct, sys, threading
resolver_path = sys.argv[2]

def resolvers():
    result = []
    with open(resolver_path) as source:
        for line in source:
            fields = line.split('#', 1)[0].split()
            if len(fields) >= 2 and fields[0] == 'nameserver':
                ipaddress.ip_address(fields[1].split('%', 1)[0])
                if fields[1] not in result:
                    result.append(fields[1])
    if not result:
        raise RuntimeError('The session runtime has no DNS nameservers')
    return result[:4]

def read_exact(connection, length):
    data = b''
    while len(data) < length:
        part = connection.recv(length - len(data))
        if not part:
            raise EOFError()
        data += part
    return data

def exchange(query, tcp):
    if len(query) < 12:
        raise ValueError('Incomplete DNS query')
    for address in resolvers():
        try:
            if tcp:
                with socket.create_connection((address, 53), timeout=2) as upstream:
                    upstream.sendall(struct.pack('!H', len(query)) + query)
                    response = read_exact(upstream, struct.unpack('!H', read_exact(upstream, 2))[0])
            else:
                family = socket.AF_INET6 if ':' in address else socket.AF_INET
                with socket.socket(family, socket.SOCK_DGRAM) as upstream:
                    upstream.settimeout(2)
                    upstream.connect((address, 53))
                    upstream.send(query)
                    response = upstream.recv(65535)
            if len(response) >= 12 and response[:2] == query[:2]:
                return response
        except (OSError, EOFError):
            pass
    print('Engine DNS: parent nameservers did not answer', flush=True)
    flags = 0x8002 | (struct.unpack('!H', query[2:4])[0] & 0x0100)
    return query[:2] + struct.pack('!H', flags) + bytes(8)

class BoundedThreads(socketserver.ThreadingMixIn):
    daemon_threads = True
    slots = threading.BoundedSemaphore(32)
    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise
    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

class UDPHandler(socketserver.BaseRequestHandler):
    def handle(self):
        query, connection = self.request
        if len(query) >= 12:
            connection.sendto(exchange(query, False), self.client_address)

class TCPHandler(socketserver.BaseRequestHandler):
    def handle(self):
        self.request.settimeout(5)
        try:
            for _ in range(64):
                length = struct.unpack('!H', read_exact(self.request, 2))[0]
                query = read_exact(self.request, length)
                response = exchange(query, True)
                self.request.sendall(struct.pack('!H', len(response)) + response)
        except (OSError, EOFError, ValueError):
            pass

class UDPServer(BoundedThreads, socketserver.UDPServer):
    max_packet_size = 65535

class TCPServer(BoundedThreads, socketserver.TCPServer):
    allow_reuse_address = True

resolvers()
address = (sys.argv[1], 53)
with UDPServer(address, UDPHandler) as udp, TCPServer(address, TCPHandler) as tcp:
    threading.Thread(target=udp.serve_forever, daemon=True).start()
    with open('/session-logs/engine-dns.ready', 'w') as target:
        target.write(str(os.getpid()))
    print('Engine DNS forwarder ready', flush=True)
    tcp.serve_forever()
`;

// Bounded startup; the process survives owner/agent turns, and Docker stops it
// with the runtime. Repeated preparation reuses the same healthy forwarder.
export const engineDnsLauncher = String.raw`
import os, signal, socket, subprocess, sys, time
code, address = sys.argv[1:3]
resolver_path = sys.argv[3] if len(sys.argv) > 3 else '/etc/resolv.conf'
pid_file = '/session-logs/engine-dns.pid'
ready_file = '/session-logs/engine-dns.ready'
marker = b'workbench-engine-dns'
pid = 0
try:
    pid = int(open(pid_file).read())
    arguments = open('/proc/%d/cmdline' % pid, 'rb').read().split(b'\0') if pid > 1 else []
    if marker in arguments:
        if code.encode() in arguments and address.encode() in arguments and resolver_path.encode() in arguments and int(open(ready_file).read()) == pid:
            with socket.create_connection((address, 53), timeout=1):
                sys.exit(0)
        os.kill(pid, signal.SIGTERM)
        for _ in range(50):
            try:
                with socket.create_connection((address, 53), timeout=0.1):
                    time.sleep(0.1)
            except OSError:
                break
        else:
            raise RuntimeError('Previous session engine DNS forwarder did not stop')
except (OSError, ValueError):
    pass
try:
    os.unlink(ready_file)
except FileNotFoundError:
    pass

with open('/session-logs/engine-dns.log', 'a') as log:
    child = subprocess.Popen(['python3', '-u', '-c', code, address, resolver_path, marker.decode()], stdout=log, stderr=log, start_new_session=True)
    with open(pid_file, 'w') as target:
        target.write(str(child.pid))
    for _ in range(100):
        if child.poll() is not None:
            raise RuntimeError('Session container-engine DNS forwarder exited; inspect engine-dns.log')
        try:
            if int(open(ready_file).read()) == child.pid:
                with socket.create_connection((address, 53), timeout=0.1):
                    sys.exit(0)
        except (OSError, ValueError):
            pass
        time.sleep(0.1)
    child.terminate()
    child.wait(timeout=5)
    raise RuntimeError('Session container-engine DNS forwarder did not become ready within 10 seconds')
`;
