skull-animatronic/
│
├── README.md
│
├── signaling-server/ # Render (Node.js WebSocket signaling)
│
├── web-client/ # Vite frontend (Vercel)
│
├── esp32-webrtc/ # ESP-IDF WebRTC firmware (audio + later video)
│
├── esp32-servo-control/ # Arduino-style ESP32 servo logic (WebSockets)
│
├── shared/ # Shared docs & message definitions
│
└── docs/ # Diagrams, notes, pinouts, learning references

Think of this like a movie studio:
    signaling-server = casting director (who talks to who)
    web-client = audience control panel
    esp32-webrtc = actor’s voice + camera
    esp32-servo-control = physical movements
    shared = script format
    docs = director’s notebook


🔄 How everything fits together (mental model)

                 ┌───────────────┐
                 │   Web Client  │
                 │  (Vite UI)    │
                 └──────┬────────┘
                        │
               WebSocket │ Signaling
                        │
            ┌───────────▼───────────┐
            │   Signaling Server     │
            │     (Render)           │
            └──────┬────────┬────────┘
                   │        │
          WebRTC    │        │  WebSocket
          Media     │        │  Servo Cmds
                   │        │
     ┌─────────────▼──┐   ┌─▼────────────────┐
     │ ESP32 / S3     │   │ ESP32 Servo Ctrl │
     │ Audio + Video  │   │ Pan/Tilt/Jaw     │
     └────────────────┘   └──────────────────┘
