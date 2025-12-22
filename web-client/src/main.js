/**
 * main.js (Vite)
 * Browser-side logic for:
 * - Connecting to the WebSocket signaling server
 * - Joining a room
 * - Creating a WebRTC connection
 * - Push-to-talk: capture mic audio only while button is held
 *
 * Heavily commented in execution order.
 */

const statusEl = document.getElementById('status');
const roomInput = document.getElementById('roomInput');
const connectBtn = document.getElementById('connectBtn');
const callBtn = document.getElementById('callBtn');
const pttBtn = document.getElementById('pttBtn');
const remoteAudio = document.getElementById('remoteAudio');

// 1) Variables that will be created as the app runs
let ws = null; // WebSocket connection to signaling server
let roomName = null; // The room we join
let peerConnection = null; // RTCPeerConnection (the WebRTC “engine”)
let localStream = null; // MediaStream from getUserMedia (microphone)
let micTrack = null; // The audio track used for push-to-talk

// 1.5) Perfect Negotiation flags (prevents offer-collision bugs)
let makingOffer = false; // true while we are creating/sending an offer
let ignoreOffer = false; // used by the "impolite" peer during collisions
let isPolite = true; // choose who is polite (browser usually polite; ESP can be impolite)

// 2) Render WebSocket URL (use wss:// in production)
const SIGNALING_URL = import.meta.env.VITE_SIGNALING_URL;

// 3) A helper to set status text (keep this for major human-friendly states)
function setStatus(text) {
	statusEl.textContent = text;
}

// 3.1) A helper logger to keep your execution order readable
function log(...args) {
	console.log('[RTC]', ...args);
}

// 4) Send JSON over WebSocket (no send if not open)
function wsSend(obj) {
	if (!ws || ws.readyState !== WebSocket.OPEN) return;
	ws.send(JSON.stringify(obj));
}

// 4.5) Cleanup PeerConnection when peer leaves / disconnects / fails
function cleanupPeerConnection({ stopLocalMic = false } = {}) {
	log('cleanupPeerConnection()', { stopLocalMic });

	// If we have a PeerConnection, remove handlers and close it
	if (peerConnection) {
		peerConnection.ontrack = null;
		peerConnection.onicecandidate = null;

		// If you used addEventListener, no need to null those handlers;
		// closing the PC is enough. We'll still close it to fully reset.
		peerConnection.close();
		peerConnection = null;
	}

	// Stop remote audio playback in the browser
	remoteAudio.srcObject = null;

	// OPTIONAL: stop mic entirely (hard reset)
	// - Useful if you want to “fully reset” the call state.
	// - Downside: next call will re-request mic capture (but usually not permission).
	if (stopLocalMic && localStream) {
		localStream.getTracks().forEach((t) => t.stop());
		localStream = null;
		micTrack = null;
	}

	setStatus('idle (peer gone)');
}

/**
 * 5) Create a new RTCPeerConnection.
 * This is the core WebRTC object in the browser.
 */
function createPeerConnection() {
	log('createPeerConnection()');

	const pc = new RTCPeerConnection({
		iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
	});

	// 5.0) If the connection needs renegotiation (tracks added/removed, etc.)
	// This fires AFTER a track is added, and tells us “you should generate a new offer”.
	pc.addEventListener('negotiationneeded', async () => {
		log('negotiationneeded');

		try {
			makingOffer = true; // mark: we are in the middle of offer creation
			const offer = await pc.createOffer();
			await pc.setLocalDescription(offer);

			// Send offer to the other peer
			wsSend({
				type: 'offer',
				room: roomName,
				sdp: pc.localDescription,
			});

			log('offer sent (negotiationneeded)');
		} catch (err) {
			console.error(err);
			setStatus('❌ offer failed');
		} finally {
			makingOffer = false; // mark: done creating offer
		}
	});

	// 5.1) ICE candidate event
	pc.onicecandidate = (event) => {
		if (!event.candidate) return;

		wsSend({
			type: 'ice',
			room: roomName,
			candidate: event.candidate,
		});
	};

	pc.ontrack = (event) => {
		log('ontrack()', event.track?.kind);

		const [remoteStream] = event.streams;
		if (remoteStream) {
			remoteAudio.srcObject = remoteStream;
			setStatus('🔊 Remote audio attached');
		}
	};

	/**
	 * IMPORTANT FIX:
	 * You were overwriting pc.onconnectionstatechange by assigning it twice.
	 * Use addEventListener so you can have multiple handlers safely.
	 */

	// 5.3) High-level PeerConnection state changes
	pc.addEventListener('connectionstatechange', () => {
		log('connectionState =', pc.connectionState);

		if (pc.connectionState === 'connected') {
			setStatus('✅ WebRTC connected');
		}

		// disconnected can be temporary; failed is more definitive
		if (pc.connectionState === 'failed') {
			setStatus('❌ WebRTC failed (TURN may be needed)');
			cleanupPeerConnection(); // soft reset by default
		}

		if (pc.connectionState === 'disconnected') {
			setStatus('⚠️ WebRTC disconnected (may recover)');
			// You can choose to wait instead of cleaning immediately
			// cleanupPeerConnection();
		}
	});

	// 5.4) ICE connection state (NAT traversal status)
	pc.addEventListener('iceconnectionstatechange', () => {
		log('iceConnectionState =', pc.iceConnectionState);

		if (pc.iceConnectionState === 'failed') {
			setStatus('❌ ICE failed (TURN may be required)');
		}

		if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
			// Don’t spam status; this is still useful as a milestone
			setStatus('✅ ICE connected (path found)');
		}
	});

	// 5.5) ICE gathering state (local candidate collection)
	pc.addEventListener('icegatheringstatechange', () => {
		log('iceGatheringState =', pc.iceGatheringState);
	});

	// 5.6) DataChannel (future: servo commands, joystick, button hold states, etc.)
	// If THIS side creates it, the other side receives it in pc.ondatachannel.
	// For now we create it so you can test "ping" messages.
	let controlChannel = null;

	// Create outgoing channel
	controlChannel = pc.createDataChannel('control');

	// DataChannel open = WebRTC path ready for control messages
	controlChannel.onopen = () => {
		log('DataChannel open');
	};

	controlChannel.onmessage = (e) => {
		log('DataChannel message:', e.data);
	};

	// If the remote side creates a channel instead, you'll receive it here:
	pc.ondatachannel = (event) => {
		log('Received DataChannel:', event.channel.label);
		const ch = event.channel;

		ch.onopen = () => log('Remote DataChannel open');
		ch.onmessage = (e) => log('Remote DataChannel message:', e.data);
	};

	return pc;
}

/**
 * 6) Acquire microphone stream.
 * Must be called from a user gesture (button press) or it may fail.
 */
async function getMicStream() {
	if (localStream) return localStream;

	log('getUserMedia(audio) start');

	localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
	micTrack = localStream.getAudioTracks()[0];

	// Start muted for push-to-talk
	micTrack.enabled = false;

	log('getUserMedia(audio) success', { trackLabel: micTrack.label });

	return localStream;
}

/**
 * 7) Push-to-talk ON
 */
function pushToTalkOn() {
	if (!micTrack) return;
	micTrack.enabled = true;
	setStatus('🎙️ PTT: talking');
}

/**
 * 8) Push-to-talk OFF
 */
function pushToTalkOff() {
	if (!micTrack) return;
	micTrack.enabled = false;
	setStatus('🤫 PTT: silent');
}

/**
 * 9) Start a call (create offer)
 */
async function startCall() {
	setStatus('starting call...');
	log('startCall()');

	// Create PC if missing
	if (!peerConnection) {
		peerConnection = createPeerConnection();
	}

	// Get mic stream (user gesture required)
	const stream = await getMicStream();

	// Add tracks only if not already added
	const alreadySendingAudio = peerConnection.getSenders().some((s) => s.track && s.track.kind === 'audio');
	if (!alreadySendingAudio) {
		stream.getTracks().forEach((track) => {
			peerConnection.addTrack(track, stream);
			log('addTrack()', track.kind);
		});
	}

	// No offer creation here.
	// Adding the track triggers negotiationneeded -> that sends offer.
	setStatus('tracks ready; negotiating...');
}

/**
 * 10) Handle incoming offer (create answer)
 */
async function handleOffer(msg) {
	log('handleOffer()');

	// msg.sdp is an RTCSessionDescriptionInit
	const offerDesc = msg.sdp;

	// Offer collision happens if:
	// - we are making an offer AND
	// - we are not stable (mid-negotiation)
	const offerCollision = offerDesc.type === 'offer' && (makingOffer || (peerConnection && peerConnection.signalingState !== 'stable'));

	// If we are the "impolite" peer, we ignore offers during collisions
	ignoreOffer = !isPolite && offerCollision;
	if (ignoreOffer) {
		log('Ignoring offer due to collision (impolite mode)');
		return;
	}

	setStatus('received offer; creating answer...');

	if (!peerConnection) {
		peerConnection = createPeerConnection();
	}

	// If we were mid-negotiation and a new offer arrives,
	// polite peers will roll back and accept the new offer.
	if (offerCollision) {
		log('Polite collision handling: rollback');
		await peerConnection.setLocalDescription({ type: 'rollback' });
	}

	// Apply remote offer
	await peerConnection.setRemoteDescription(offerDesc);

	// Ensure we have local mic tracks added (only add once)
	const stream = await getMicStream();

	// Avoid adding duplicate tracks on re-offers:
	const alreadySendingAudio = peerConnection.getSenders().some((s) => s.track && s.track.kind === 'audio');
	if (!alreadySendingAudio) {
		stream.getTracks().forEach((track) => {
			peerConnection.addTrack(track, stream);
			log('addTrack()', track.kind);
		});
	}

	// Create + set answer
	const answer = await peerConnection.createAnswer();
	await peerConnection.setLocalDescription(answer);

	wsSend({
		type: 'answer',
		room: roomName,
		sdp: peerConnection.localDescription,
	});

	setStatus('answer sent; connecting...');
	log('answer sent');
}

/**
 * 11) Handle incoming answer
 */
async function handleAnswer(msg) {
	log('handleAnswer()');

	if (!peerConnection) return;

	// If we ignored an offer earlier (impolite collision), we might also ignore answer paths
	if (ignoreOffer) return;

	setStatus('received answer; finishing setup...');
	await peerConnection.setRemoteDescription(msg.sdp);
	setStatus('connected (ICE negotiating)...');
}

/**
 * 12) Handle incoming ICE candidate
 */
async function handleIce(msg) {
	if (!peerConnection) return;
	await peerConnection.addIceCandidate(msg.candidate);
	log('addIceCandidate()');
}

/**
 * 13) Connect to signaling and join room
 */
function connectSignaling() {
	roomName = roomInput.value.trim();

	if (!roomName) {
		alert('Enter a room name');
		return;
	}

	setStatus('connecting signaling...');
	log('connectSignaling()', SIGNALING_URL, roomName);

	ws = new WebSocket(SIGNALING_URL);

	ws.onopen = () => {
		setStatus('signaling connected; joining room...');
		log('ws open -> join');

		wsSend({ type: 'join', room: roomName });

		callBtn.disabled = false;
	};

	ws.onmessage = async (event) => {
		const msg = JSON.parse(event.data);
		log('ws message', msg.type);

		if (msg.type === 'joined') {
			setStatus(`joined room: ${msg.room}`);
			pttBtn.disabled = false;
			return;
		}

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

		if (msg.type === 'peer-left') {
			setStatus('❌ Peer disconnected');
			cleanupPeerConnection(); // soft reset
			return;
		}
	};

	ws.onclose = () => {
		setStatus('signaling disconnected');
		log('ws closed');

		callBtn.disabled = true;
		pttBtn.disabled = true;

		// If you want: also clean up RTC when signaling drops
		cleanupPeerConnection();
	};

	ws.onerror = () => {
		setStatus('signaling error');
		log('ws error');
	};
}

/**
 * 14) UI events
 */
connectBtn.onclick = () => connectSignaling();
callBtn.onclick = () => startCall();

pttBtn.onpointerdown = () => pushToTalkOn();
pttBtn.onpointerup = () => pushToTalkOff();
pttBtn.onpointercancel = () => pushToTalkOff();
pttBtn.onpointerleave = () => pushToTalkOff();
