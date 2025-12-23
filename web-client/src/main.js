/**
 * main.js (Vite)
 * Browser-side logic for:
 * - Connecting to the WebSocket signaling server
 * - Joining a room
 * - Creating a WebRTC connection
 * - Push-to-talk: capture mic audio only while button is held
 *
 * This version implements the "Perfect Negotiation" pattern and
 * avoids trying to create an offer while the PC is in a
 * non-stable state (prevents have-remote-offer errors).
 */

const statusEl = document.getElementById('status');
const roomInput = document.getElementById('roomInput');
const connectBtn = document.getElementById('connectBtn');
const callBtn = document.getElementById('callBtn');
const pttBtn = document.getElementById('pttBtn');
const remoteAudio = document.getElementById('remoteAudio');

// Runtime state
let ws = null;
let roomName = null;
let peerConnection = null;
let localStream = null;
let micTrack = null;

let myPeerId = null;
const remotePeers = new Set();
let targetPeerId = null;
let pendingIceCandidates = [];

// Perfect negotiation flags
let makingOffer = false;
let ignoreOffer = false;
let isPolite = true; // will be determined once we know peer IDs

// Add after existing let declarations
let localAudioEl = null; // will be created when we get mic
let localMonitor = false; // set true if you want to hear your mic locally

// Signaling URL (set via Vite env)
const SIGNALING_URL = import.meta.env.VITE_SIGNALING_URL;

// Helpers
function setStatus(text) {
	statusEl.textContent = text;
}
function log(...args) {
	console.log('[RTC]', ...args);
}
function wsSend(obj) {
	if (!ws || ws.readyState !== WebSocket.OPEN) return;
	ws.send(JSON.stringify(obj));
}
function flushPendingIce(toPeerId) {
	if (!toPeerId || pendingIceCandidates.length === 0) return;
	for (const candidate of pendingIceCandidates) {
		wsSend({
			type: 'ice',
			to: toPeerId,
			room: roomName,
			candidate,
		});
	}
	pendingIceCandidates = [];
}

/**
 * Clean up PC
 */
function cleanupPeerConnection({ stopLocalMic = false } = {}) {
	log('cleanupPeerConnection()', { stopLocalMic });

	if (peerConnection) {
		peerConnection.ontrack = null;
		peerConnection.onicecandidate = null;
		peerConnection.ondatachannel = null;
		peerConnection.close();
		peerConnection = null;
	}

	remoteAudio.srcObject = null;

	if (stopLocalMic && localStream) {
		localStream.getTracks().forEach((t) => t.stop());
		localStream = null;
		micTrack = null;
	}

	setStatus('idle (peer gone)');
}

// helper to request higher audio bitrate for the outbound audio sender
async function setAudioMaxBitrate(pc, maxBitrateKbps = 64) {
	// maxBitrateKbps: e.g., 64, 128. Start modest (64 kbps) and increase if network can handle it.
	const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'audio');
	if (!sender) {
		console.warn('No audio sender found to set bitrate');
		return;
	}
	try {
		const params = sender.getParameters();
		if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
		params.encodings.forEach((enc) => {
			enc.maxBitrate = maxBitrateKbps * 1000; // set in bps
		});
		await sender.setParameters(params);
		log('Requested audio maxBitrate (kbps) =', maxBitrateKbps);
	} catch (err) {
		console.warn('setAudioMaxBitrate failed', err);
	}
}

/**
 * Create RTCPeerConnection with Perfect Negotiation handling built-in
 */
function createPeerConnection() {
	log('createPeerConnection()');

	const pc = new RTCPeerConnection({
		iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
	});

	// Negotiationneeded -> create offer and send to target (if known)
	pc.addEventListener('negotiationneeded', async () => {
		log('negotiationneeded fired');

		// GUARD: Don't try to create an offer if we are already creating one
		// or the signaling state is not stable (e.g., have-remote-offer).
		// This prevents "Failed to set local offer sdp: Called in wrong state: have-remote-offer".
		if (makingOffer || pc.signalingState !== 'stable') {
			log('Skipping negotiationneeded: makingOffer=', makingOffer, 'signalingState=', pc.signalingState);
			return;
		}

		try {
			makingOffer = true;
			const offer = await pc.createOffer();
			await pc.setLocalDescription(offer);

			// Only send offer if we have a target peer
			if (!targetPeerId) {
				console.warn('No targetPeerId available; not sending offer');
				setStatus('❌ No remote peer - cannot offer');
			} else {
				wsSend({
					type: 'offer',
					to: targetPeerId,
					room: roomName,
					sdp: pc.localDescription,
				});
				log('offer sent to', targetPeerId);
			}
		} catch (err) {
			// It's possible setLocalDescription fails if state changed between checks;
			// guard above reduces this, but we still catch to avoid uncaught exceptions.
			console.error('negotiationneeded -> error during offer creation/setLocalDescription', err);
		} finally {
			makingOffer = false;
		}
	});

	// ICE candidate handling (buffer until we have target)
	pc.onicecandidate = (e) => {
		if (!e.candidate) return;
		if (targetPeerId) {
			wsSend({
				type: 'ice',
				to: targetPeerId,
				room: roomName,
				candidate: e.candidate,
			});
		} else {
			pendingIceCandidates.push(e.candidate);
			log('Buffered ICE candidate (no target yet)');
		}
	};

	pc.ontrack = (event) => {
		log('ontrack()', event.track?.kind);

		const [remoteStream] = event.streams;
		if (remoteStream) {
			remoteAudio.srcObject = remoteStream;

			// Some browsers require a user gesture to allow audio playback.
			// Try to play explicitly and catch failures.
			(async () => {
				try {
					await remoteAudio.play();
					setStatus('🔊 Remote audio attached');
				} catch (err) {
					// If autoplay is blocked, UI needs a user gesture (click) to enable audio.
					console.warn('remoteAudio.play() failed (autoplay blocked). Provide a user gesture to enable audio.', err);
					setStatus('Remote audio attached (click to enable playback)');
				}
			})();
		}
	};

	// Data channel creation (optional)
	const controlChannel = pc.createDataChannel('control');
	controlChannel.onopen = () => log('DataChannel open');
	controlChannel.onmessage = (e) => log('DataChannel msg', e.data);

	pc.ondatachannel = (ev) => {
		log('Received datachannel', ev.channel.label);
		const ch = ev.channel;
		ch.onopen = () => log('Remote DataChannel open');
		ch.onmessage = (e) => log('Remote DataChannel message', e.data);
	};

	// Connection state handlers
	pc.addEventListener('connectionstatechange', () => {
		log('connectionState', pc.connectionState);
		if (pc.connectionState === 'connected') setStatus('✅ WebRTC connected');
		if (pc.connectionState === 'failed') {
			setStatus('❌ WebRTC failed');
			cleanupPeerConnection();
		}
	});

	pc.addEventListener('iceconnectionstatechange', () => {
		log('iceConnectionState', pc.iceConnectionState);
		if (pc.iceConnectionState === 'failed') setStatus('❌ ICE failed');
		if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') setStatus('✅ ICE connected');
	});

	return pc;
}

/**
 * Acquire microphone stream
 */
// Replace your getMicStream() with this
async function getMicStream() {
	if (localStream) return localStream;

	log('getUserMedia(audio) start (adjusted constraints)');

	// Try disabling noiseSuppression and autoGainControl which often muffle audio.
	// Keep echoCancellation ON only if you need to avoid acoustic feedback when using speakers.
	// If you use headphones, consider turning echoCancellation OFF for clearer audio.
	const constraints = {
		audio: {
			echoCancellation: false, // try false if you use headphones; true if you need echo suppression
			noiseSuppression: false, // often muffles — try false to improve naturalness
			autoGainControl: false, // avoid automatic gain that squashes dynamics
			sampleRate: 48000, // preferred sample rate (browser may or may not honor)
			channelCount: 1,
			// sampleSize: 16,            // optional
		},
		video: false,
	};

	localStream = await navigator.mediaDevices.getUserMedia(constraints);
	micTrack = localStream.getAudioTracks()[0];

	// Start muted for push-to-talk
	micTrack.enabled = false;

	// Create a local audio element for optional monitoring (do not auto-attach)
	if (!localAudioEl) {
		localAudioEl = document.createElement('audio');
		localAudioEl.autoplay = true;
		localAudioEl.playsInline = true;
		localAudioEl.muted = !localMonitor; // use monitor toggle
		localAudioEl.srcObject = localStream;
	}

	log('getUserMedia(audio) success', {
		trackLabel: micTrack.label,
		constraints,
	});

	return localStream;
}

function pushToTalkOn() {
	if (!micTrack) return;
	micTrack.enabled = true;
	setStatus('🎙️ PTT: talking');

	// If local monitor requested, unmute local audio element (this is a user gesture)
	if (localAudioEl) {
		localAudioEl.muted = false;
		// ensure playback
		localAudioEl.play().catch((e) => console.warn('localAudioEl.play() failed', e));
	}
}

function pushToTalkOff() {
	if (!micTrack) return;
	micTrack.enabled = false;
	setStatus('🤫 PTT: silent');

	if (localAudioEl) {
		localAudioEl.muted = true;
	}
}

/**
 * Start Call: attach mic and let negotiationneeded fire
 */
async function startCall() {
	setStatus('starting call...');
	log('startCall()');
	if (!peerConnection) peerConnection = createPeerConnection();

	const stream = await getMicStream();

	const alreadySendingAudio = peerConnection.getSenders().some((s) => s.track && s.track.kind === 'audio');
	if (!alreadySendingAudio) {
		stream.getTracks().forEach((track) => {
			peerConnection.addTrack(track, stream);
			log('addTrack', track.kind);
		});
		// Request a higher bitrate for audio (try 64 kbps)
		setAudioMaxBitrate(peerConnection, 64);
	}

	setStatus('tracks ready; negotiating...');
}

/**
 * Handle incoming offer with Perfect Negotiation flow
 */
async function handleOffer(msg) {
	log('handleOffer from', msg.from);

	// Ensure we have a PC
	if (!peerConnection) peerConnection = createPeerConnection();

	const offerDesc = msg.sdp;

	// Collision detection
	const offerCollision = makingOffer || peerConnection.signalingState !== 'stable';
	ignoreOffer = !isPolite && offerCollision;
	if (ignoreOffer) {
		log('Ignoring offer due to collision (impolite)');
		return;
	}

	try {
		if (offerCollision && isPolite) {
			// If polite and collision, rollback our local description to accept the incoming offer
			log('Offer collision but polite -> rollback local description first');
			await peerConnection.setLocalDescription({ type: 'rollback' });
		}

		// Apply remote offer
		await peerConnection.setRemoteDescription(offerDesc);

		// Ensure local mic tracks are present
		const stream = await getMicStream();
		const alreadySendingAudio = peerConnection.getSenders().some((s) => s.track && s.track.kind === 'audio');
		if (!alreadySendingAudio) {
			stream.getTracks().forEach((track) => {
				peerConnection.addTrack(track, stream);
				log('addTrack', track.kind);
			});
		}

		// Create and send answer targeted back to the offerer
		const answer = await peerConnection.createAnswer();
		await peerConnection.setLocalDescription(answer);

		// Set target and flush ICE buffer (so our buffered candidates reach caller)
		targetPeerId = msg.from;
		flushPendingIce(targetPeerId);

		wsSend({
			type: 'answer',
			to: msg.from,
			room: roomName,
			sdp: peerConnection.localDescription,
		});

		setStatus('answer sent; connecting...');
		log('answer sent to', msg.from);
	} catch (err) {
		console.error('Error handling offer', err);
	}
}

/**
 * Handle incoming answer safely (guard against state errors)
 */
async function handleAnswer(msg) {
	log('handleAnswer from', msg.from);

	if (!peerConnection) {
		console.warn('Received answer but no PeerConnection exists yet.');
		return;
	}

	// If we ignored an offer earlier, ignore answer paths too
	if (ignoreOffer) {
		log('Ignoring answer (we previously ignored an offer)');
		return;
	}

	// If we are already stable, the answer is likely duplicate/out-of-order
	if (peerConnection.signalingState === 'stable') {
		console.warn('Received answer while signalingState is stable — ignoring to avoid InvalidStateError');
		return;
	}

	// Ensure target and flush ICE candidates before applying answer
	targetPeerId = msg.from;
	flushPendingIce(targetPeerId);

	try {
		await peerConnection.setRemoteDescription(msg.sdp);
		setStatus('connected (ICE negotiating)...');
		log('setRemoteDescription(answer) succeeded');
	} catch (err) {
		console.error('Failed to setRemoteDescription(answer)', err, 'signalingState=', peerConnection.signalingState);
	}
}

/**
 * Handle incoming ICE candidate
 */
async function handleIce(msg) {
	log('handleIce from', msg.from);
	if (!peerConnection) {
		// Buffer in case PC isn't created yet
		pendingIceCandidates.push(msg.candidate);
		log('Buffered ICE candidate because PC missing');
		return;
	}
	try {
		await peerConnection.addIceCandidate(msg.candidate);
		log('addIceCandidate succeeded');
	} catch (err) {
		console.error('Failed to add ICE candidate', err);
	}
}

/**
 * Connect to signaling server and join room
 */
function connectSignaling() {
	roomName = roomInput.value.trim();
	if (!roomName) {
		alert('Enter a room name');
		return;
	}

	setStatus('connecting signaling...');
	log('connectSignaling', SIGNALING_URL, roomName);

	ws = new WebSocket(SIGNALING_URL);

	ws.onopen = () => {
		setStatus('signaling connected; joining room...');
		log('ws open -> join');
		wsSend({ type: 'join', room: roomName });
		callBtn.disabled = false;
	};

	ws.onmessage = async (event) => {
		const msg = JSON.parse(event.data);
		log('ws message', msg.type, msg);

		// Assign myPeerId from welcome/joined
		if (msg.type === 'welcome') {
			myPeerId = msg.peerId;
			log('myPeerId =', myPeerId);
			return;
		}
		if (msg.type === 'joined') {
			setStatus(`joined room: ${msg.room}`);
			pttBtn.disabled = false;
			if (!myPeerId && msg.peerId) myPeerId = msg.peerId;
			return;
		}

		// Peers list (on join)
		if (msg.type === 'peers') {
			remotePeers.clear();
			for (const p of msg.peers || []) remotePeers.add(p);
			// select first remote peer as target (simple default)
			if (remotePeers.size > 0 && !targetPeerId) {
				targetPeerId = Array.from(remotePeers)[0];
				log('selected targetPeerId', targetPeerId);
				// Determine politeness deterministically: lower peerId is polite
				if (myPeerId && targetPeerId) isPolite = myPeerId < targetPeerId;
				flushPendingIce(targetPeerId);
			}
			return;
		}

		// New peer joined
		if (msg.type === 'peer-joined') {
			log('peer joined', msg.peerId);
			remotePeers.add(msg.peerId);
			if (!targetPeerId) {
				targetPeerId = msg.peerId;
				log('selected targetPeerId', targetPeerId);
				if (myPeerId && targetPeerId) isPolite = myPeerId < targetPeerId;
				flushPendingIce(targetPeerId);
			}
			return;
		}

		// Peer left
		if (msg.type === 'peer-left') {
			log('peer left', msg.peerId);
			remotePeers.delete(msg.peerId);
			if (targetPeerId === msg.peerId) {
				targetPeerId = remotePeers.size > 0 ? Array.from(remotePeers)[0] : null;
				log('new targetPeerId', targetPeerId);
				if (targetPeerId) flushPendingIce(targetPeerId);
			}
			setStatus('❌ Peer disconnected');
			cleanupPeerConnection();
			return;
		}

		// Signaling messages
		if (msg.type === 'offer') {
			await handleOffer(msg);
			return;
		}
		if (msg.type === 'answer') {
			await handleAnswer(msg);
			return;
		}
		if (msg.type === 'ice') {
			await handleIce(msg);
			return;
		}

		// errors / unknowns
		if (msg.type === 'error') {
			console.warn('Signaling server error:', msg.message);
		}
	};

	ws.onclose = () => {
		setStatus('signaling disconnected');
		log('ws closed');
		callBtn.disabled = true;
		pttBtn.disabled = true;
		cleanupPeerConnection();
	};

	ws.onerror = (e) => {
		setStatus('signaling error');
		log('ws error', e);
	};
}

/**
 * UI bindings
 */
connectBtn.onclick = () => connectSignaling();
callBtn.onclick = () => startCall();

pttBtn.onpointerdown = () => pushToTalkOn();
pttBtn.onpointerup = () => pushToTalkOff();
pttBtn.onpointercancel = () => pushToTalkOff();
pttBtn.onpointerleave = () => pushToTalkOff();
