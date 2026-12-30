'use strict';

// Simple in-memory Server-Sent Events hub for real-time map updates
class SSEHub {
  constructor() {
    this.clients = new Set();
    this.heartbeat = setInterval(() => this.ping(), 25000);
    if (this.heartbeat.unref) this.heartbeat.unref();
  }

  addClient(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, clients: this.clients.size + 1 })}\n\n`);
    this.clients.add(res);

    res.on('close', () => {
      this.clients.delete(res);
    });
  }

  broadcast(event, payload) {
    const message = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.clients) {
      try {
        res.write(message);
      } catch (_) {
        this.clients.delete(res);
      }
    }
  }

  ping() {
    const chunk = ': ping\n\n';
    for (const res of this.clients) {
      try {
        res.write(chunk);
      } catch (_) {
        this.clients.delete(res);
      }
    }
  }

  close() {
    clearInterval(this.heartbeat);
    for (const res of this.clients) {
      try {
        res.end();
      } catch (_) {
        // ignore
      }
    }
    this.clients.clear();
  }
}

module.exports = new SSEHub();
