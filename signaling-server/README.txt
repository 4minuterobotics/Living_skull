signaling-server/
├── package.json
├── server.js
├── .gitignore
└── README.md

Purpose
    - WebSocket server
    - Handles rooms
    - Relays:
        SDP offers
        SDP answers
        ICE candidates
Why it’s isolated
    - Keeps backend deployment simple
    - Lets you restart ESPs without touching frontend
    - Easy to debug with console.log


Browser  ─┐
          ├─ WebSocket ── signaling-server ── WebSocket ─┐
ESP-EYE ──┘                                               ├─ exchange SDP/ICE
                                                          │
ESP32-Audio ──────────────────────────────────────────────┘
