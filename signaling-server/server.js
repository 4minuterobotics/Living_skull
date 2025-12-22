/**
 * server.js
 * A tiny WebSocket signaling server for WebRTC.
 *
 * What it does:
 * - Accepts WebSocket connections from peers (browser, ESP, etc.)
 * - Lets each peer "join" a named room
 * - Relays WebRTC signaling messages (offer/answer/ice) to specific peers in the same room (no broadcast)
 *
 * IMPORTANT: This server does NOT transmit audio/video.
 * It only helps peers exchange setup messages so WebRTC can connect directly peer-to-peer (or via TURN).
 */

import http from 'http'; // Node’s HTTP server (needed as the base for WebSockets)
import { WebSocketServer } from 'ws'; // The 'ws' library creates a WebSocket server

// Render (and most hosts) provide PORT via environment variables.
// If PORT isn't set (local dev), default to 3000.
const PORT = process.env.PORT || 3000;

// Create an HTTP server.
// We don't really serve pages here — we just need an HTTP server to "upgrade" to WebSockets.
const httpServer = http.createServer((req, res) => {
	// Basic health check endpoint (useful for Render)
	res.writeHead(200, { 'Content-Type': 'text/plain' });
	res.end('signaling server ok\n');
});

// Create a WebSocket server that listens on top of the HTTP server.
const wss = new WebSocketServer({ server: httpServer });

/**
 * rooms is a Map:
 * key   = roomName (string)
 * value = Set of WebSocket connections currently in that room
 */
const rooms = new Map();

/**
 * Helper: safely JSON.parse incoming messages.
 * If parsing fails, return null.
 */
function safeParseJSON(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * Helper: send JSON to a socket if it's open.
 */
function sendJSON(ws, obj) {
	if (ws.readyState === ws.OPEN) {
		ws.send(JSON.stringify(obj));
	}
}

/**
 * When a new client connects:
 * - ws is the socket for that client
 */
wss.on('connection', (ws) => {
	// Track the room this socket joined (if any)
	ws.roomName = null;

	// Optional: give each socket a simple ID (for debugging + routing)
	ws.peerId = crypto.randomUUID();

	// Tell the client its ID (debug-friendly)
	sendJSON(ws, { type: 'welcome', peerId: ws.peerId });

	/**
	 * MESSAGE HANDLING:
	 * The client will send JSON messages like:
	 * - { type: "join", room: "skull-01" }
	 * - { type: "offer", room: "skull-01", sdp: {...}, to: "<peerId>" }
	 * - { type: "answer", room: "skull-01", sdp: {...}, to: "<peerId>" }
	 * - { type: "ice", room: "skull-01", candidate: {...}, to: "<peerId>" }
	 */
	ws.on('message', (data) => {
		// Convert message data into a string
		const text = data.toString();

		// Parse JSON
		const msg = safeParseJSON(text);

		// If the client sent invalid JSON, ignore it
		if (!msg || typeof msg.type !== 'string') return;

		// Handle JOIN first, because other messages depend on room membership
		if (msg.type === 'join') {
			const roomName = String(msg.room || '');

			// If no room name was provided, reject
			if (!roomName) {
				sendJSON(ws, { type: 'error', message: 'join requires room' });
				return;
			}

			// If the socket was already in a room, remove it from that room first
			if (ws.roomName) {
				const oldSet = rooms.get(ws.roomName);
				if (oldSet) oldSet.delete(ws);
			}

			// Save the new room name on the socket
			ws.roomName = roomName;

			// Create the room set if it doesn't exist yet
			if (!rooms.has(roomName)) rooms.set(roomName, new Set());

			// Add this socket to the room
			rooms.get(roomName).add(ws);

			// Tell this socket it successfully joined
			sendJSON(ws, { type: 'joined', room: roomName, peerId: ws.peerId });

			// Send the joining client a list of existing peerIds in the room (so it can target one)
			const peers = Array.from(rooms.get(roomName))
				.filter((s) => s !== ws)
				.map((s) => s.peerId);
			sendJSON(ws, { type: 'peers', peers });

			// Notify others in the room that a new peer arrived
			for (const other of rooms.get(roomName)) {
				if (other !== ws) {
					sendJSON(other, { type: 'peer-joined', peerId: ws.peerId });
				}
			}

			return; // Done handling join
		}

		// From here on, we assume the socket is in a room
		const roomName = ws.roomName;

		// If they haven't joined a room yet, tell them they must join first
		if (!roomName) {
			sendJSON(ws, { type: 'error', message: 'must join a room first' });
			return;
		}

		// Relay signaling messages to others in the room
		const set = rooms.get(roomName);
		if (!set) return;

		// Only allow known signaling message types
		const allowed = new Set(['offer', 'answer', 'ice']);
		if (!allowed.has(msg.type)) return;

		// Build relay payload (include `from`)
		const relay = { type: msg.type, from: ws.peerId };
		if (msg.type === 'offer' || msg.type === 'answer') relay.sdp = msg.sdp;
		if (msg.type === 'ice') relay.candidate = msg.candidate;

		// If a target peerId was provided, send only to that peer (no broadcast)
		if (msg.to) {
			let found = false;
			for (const other of set) {
				if (other.peerId === msg.to) {
					sendJSON(other, relay);
					found = true;
					break;
				}
			}
			// If target not found, optionally notify sender
			if (!found) {
				sendJSON(ws, { type: 'error', message: `target peer ${msg.to} not found in room` });
			}
			return;
		}

		// No `to` field -> IGNORE to avoid broadcast. You can change this to broadcast if you truly want it.
		sendJSON(ws, { type: 'error', message: 'no target (to) specified; message ignored to avoid broadcast' });
	});

	/**
	 * When a client disconnects:
	 * - remove it from its room
	 * - notify the remaining peers in that room
	 */
	ws.on('close', () => {
		const roomName = ws.roomName;
		if (!roomName) return;

		const set = rooms.get(roomName);
		if (!set) return;

		// Remove from the set
		set.delete(ws);

		// Notify others
		for (const other of set) {
			sendJSON(other, { type: 'peer-left', peerId: ws.peerId });
		}

		// If room is empty, delete it
		if (set.size === 0) rooms.delete(roomName);
	});
});

// Start the HTTP server (which also enables WebSockets)
httpServer.listen(PORT, () => {
	console.log(`Signaling server running on port ${PORT}`);
});
