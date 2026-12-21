"""A small framed protocol over one authenticated SSH channel."""
import gzip
import hashlib
import io
import json
import struct

VERSION = 1
MAX_FRAME = 32 * 1024**2
MAX_MANIFEST = 96 * 1024**2
CHUNK = 256 * 1024
HEADER = struct.Struct("!cI")


class ProtocolError(ValueError):
    pass


def exact(stream, size):
    buf = bytearray()
    while len(buf) < size:
        part = stream.read(size - len(buf))
        if not part:
            raise EOFError("SSH stream closed without a complete response")
        buf.extend(part)
    return bytes(buf)


def frame(stream, tag, payload=b""):
    if len(payload) > MAX_FRAME:
        raise ProtocolError("frame too large")
    stream.write(HEADER.pack(tag, len(payload)))
    if payload:
        stream.write(payload)
    stream.flush()


def receive(stream, limit=MAX_FRAME):
    tag, length = HEADER.unpack(exact(stream, HEADER.size))
    if length > limit:
        raise ProtocolError("oversized message")
    return tag, exact(stream, length)


def encode(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def pack(data):
    raw = encode(data)
    if len(raw) > MAX_MANIFEST:
        raise ProtocolError("manifest too large")
    return gzip.compress(raw, compresslevel=1, mtime=0)


def unpack(data):
    raw = gzip.GzipFile(fileobj=io.BytesIO(data)).read(MAX_MANIFEST + 1)
    if len(raw) > MAX_MANIFEST:
        raise ProtocolError("manifest too large")
    return json.loads(raw)


def tree_id(rows):
    return hashlib.sha256(encode(rows)).hexdigest()


class Upload:
    def __init__(self, stream):
        self.stream = stream

    def write(self, data):
        for i in range(0, len(data), CHUNK):
            frame(self.stream, b"D", data[i:i + CHUNK])
        return len(data)

    def flush(self):
        self.stream.flush()


class Download:
    def __init__(self, stream):
        self.stream = stream
        self.done = False
        self.buffer = b""

    def read(self, n):
        while not self.done and len(self.buffer) < n:
            kind, data = receive(self.stream, CHUNK)
            if kind == b"Z" and not data:
                self.done = True
                break
            if kind != b"D" or not data:
                raise ProtocolError("bad archive frame")
            self.buffer += data
        chunk, self.buffer = self.buffer[:n], self.buffer[n:]
        return chunk
