/**
 * server.js (Render-ready)
 *
 * Changes vs your version:
 * 1) Explicit crypto import (safe across Node versions / environments)
 * 2) Heartbeat ping/pong so dead connections get cleaned up behind proxies
 * 3) Graceful shutdown on SIGTERM (Render sends this on deploy/restart)
 * 4) Slightly stricter/safer message handling
 */

import http from 'http'; // HTTP server used as the upgrade base for WebSockets
import crypto from 'crypto'; // Explicit import so randomUUID works reliably
import { WebSocketServer } from 'ws'; // WebSocket server implementation

// Render provides PORT. Default 3000 for local dev.
const PORT = process.env.PORT || 3000;

/**
 * HTTP server:
 * Render health checks can hit this.
 * You don't need Express here; keep it lightweight.
 */
const httpServer = http.createServer((req, res) => {
	// Simple health check response
	res.writeHead(200, { 'Content-Type': 'text/plain' });
	res.end('signaling server ok\n');
});

/**
 * WebSocket server on top of our HTTP server.
 * NOTE: We don't set a path here; you can if you want (e.g. { path: "/signal" }).
 */
const wss = new WebSocketServer({ server: httpServer });

/**
 * rooms:
 * key   = room name string
 * value = Set of WebSocket connections currently in that room
 */
const rooms = new Map();

/**
 * Safely parse JSON. Return null if invalid.
 */
function safeParseJSON(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * Send JSON if socket is open.
 */
function sendJSON(ws, obj) {
	if (ws.readyState === ws.OPEN) {
		ws.send(JSON.stringify(obj));
	}
}

/**
 * HEARTBEAT:
 * Render/load balancers/proxies can leave "half-open" sockets.
 * This keeps your room sets from filling with zombie connections.
 *
 * Execution:
 * - Every 30s, ping each socket
 * - If we didn't get a pong from last interval, terminate it
 */
function heartbeat() {
	this.isAlive = true;
}

wss.on('connection', (ws) => {
	// Track membership + routing
	ws.roomName = null;
	ws.peerId = crypto.randomUUID();

	// Mark alive for heartbeat tracking
	ws.isAlive = true;

	// If client responds to our ping, mark it alive again
	ws.on('pong', heartbeat);

	// Tell client who they are (useful for targeting)
	sendJSON(ws, { type: 'welcome', peerId: ws.peerId });

	/**
	 * MESSAGE FLOW (in the order it matters):
	 * 1) Client must send { type: "join", room: "skull-01" }
	 * 2) Then it may send { type: "offer"/"answer"/"ice", to: "<peerId>", ... }
	 */
	ws.on('message', (data) => {
		// Convert raw message -> string
		const text = data.toString();

		// Parse JSON safely
		const msg = safeParseJSON(text);

		// Ignore junk
		if (!msg || typeof msg.type !== 'string') return;

		// -------- 1) JOIN --------
		if (msg.type === 'join') {
			const roomName = String(msg.room || '').trim();

			if (!roomName) {
				sendJSON(ws, { type: 'error', message: 'join requires room' });
				return;
			}

			// If already in a room, remove from it
			if (ws.roomName) {
				const oldSet = rooms.get(ws.roomName);
				if (oldSet) oldSet.delete(ws);
			}

			// Save + add to new room
			ws.roomName = roomName;

			if (!rooms.has(roomName)) rooms.set(roomName, new Set());
			rooms.get(roomName).add(ws);

			// Confirm join
			sendJSON(ws, { type: 'joined', room: roomName, peerId: ws.peerId });

			// Send the joining peer the list of existing peers in the room
			const peers = Array.from(rooms.get(roomName))
				.filter((s) => s !== ws)
				.map((s) => s.peerId);

			sendJSON(ws, { type: 'peers', peers });

			// Notify others that someone joined
			for (const other of rooms.get(roomName)) {
				if (other !== ws) {
					sendJSON(other, { type: 'peer-joined', peerId: ws.peerId });
				}
			}

			return; // Stop here; join handled.
		}

		// -------- 2) EVERYTHING ELSE REQUIRES ROOM --------
		const roomName = ws.roomName;

		if (!roomName) {
			sendJSON(ws, { type: 'error', message: 'must join a room first' });
			return;
		}

		const set = rooms.get(roomName);
		if (!set) return;

		// Only allow known signaling message types
		const allowed = new Set(['offer', 'answer', 'ice']);
		if (!allowed.has(msg.type)) return;

		// Require a target peerId to avoid broadcast
		const to = String(msg.to || '').trim();
		if (!to) {
			sendJSON(ws, {
				type: 'error',
				message: 'no target (to) specified; message ignored to avoid broadcast',
			});
			return;
		}

		// Build the relay payload (always include from)
		const relay = { type: msg.type, from: ws.peerId };

		if (msg.type === 'offer' || msg.type === 'answer') {
			relay.sdp = msg.sdp;
		} else if (msg.type === 'ice') {
			relay.candidate = msg.candidate;
		}

		// Find the target socket in the same room and forward
		let found = false;
		for (const other of set) {
			if (other.peerId === to) {
				sendJSON(other, relay);
				found = true;
				break;
			}
		}

		if (!found) {
			sendJSON(ws, { type: 'error', message: `target peer ${to} not found in room` });
		}
	});

	/**
	 * CLOSE:
	 * Remove from room and notify remaining peers.
	 */
	ws.on('close', () => {
		const roomName = ws.roomName;
		if (!roomName) return;

		const set = rooms.get(roomName);
		if (!set) return;

		set.delete(ws);

		for (const other of set) {
			sendJSON(other, { type: 'peer-left', peerId: ws.peerId });
		}

		if (set.size === 0) rooms.delete(roomName);
	});
});

/**
 * Heartbeat timer (runs forever while server is up)
 */
const interval = setInterval(() => {
	wss.clients.forEach((ws) => {
		if (ws.isAlive === false) {
			// Kill dead socket (will trigger 'close' and cleanup room membership)
			return ws.terminate();
		}

		// Mark as dead unless we get a pong back
		ws.isAlive = false;

		// Ping client; browser and most WS clients auto-respond with pong
		ws.ping();
	});
}, 30_000);

/**
 * If the WS server closes, stop heartbeat timer.
 */
wss.on('close', () => clearInterval(interval));

/**
 * Graceful shutdown:
 * Render will send SIGTERM on deploy/restart.
 * Close server so clients reconnect cleanly.
 */
process.on('SIGTERM', () => {
	console.log('SIGTERM received: shutting down gracefully...');

	// Stop accepting new connections
	httpServer.close(() => {
		console.log('HTTP server closed.');
	});

	// Close all websocket clients
	wss.clients.forEach((ws) => {
		try {
			ws.close(1001, 'Server shutting down');
		} catch {}
	});

	// Give a moment for close frames to flush, then exit
	setTimeout(() => process.exit(0), 1000);
});

// Start server
httpServer.listen(PORT, () => {
	console.log(`Signaling server running on port ${PORT}`);
});
