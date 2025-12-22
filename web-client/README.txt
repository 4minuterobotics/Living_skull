(Vite → Vercel)

web-client/
├── index.html
├── vite.config.js
├── package.json
├── .env
├── public/
│   └── skull.png
└── src/
    ├── main.js              # WebRTC + WebSocket logic
    ├── rtc/
    │   ├── peer.js          # RTCPeerConnection creation
    │   ├── audio.js         # mic capture, push-to-talk
    │   └── video.js         # later: ESP-EYE stream handling
    ├── ws/
    │   └── signaling.js     # WebSocket signaling helpers
    ├── ui/
    │   ├── buttons.js
    │   └── status.js
    └── styles/
        └── main.css


Why split rtc/, ws/, ui/
    - WebRTC is already mentally heavy. This prevents “1,000-line JS soup”.
    - You’ll read code like:
        createPeerConnection()
        startPushToTalk()
        sendOffer()
    - Instead of:
        // what does this even do anymore??

